import { StringDecoder } from "node:string_decoder";
import type { ObjectStorage } from "../../../infrastructure/object-storage.js";
import { DomainError } from "../../../shared/errors.js";
import type { NorthDatasetFieldType } from "../../../lib/database.js";
import { datasetImportLimits, type DatasetImportLimits } from "./import-limits.js";
import { createParserSandbox, type ParserSandbox } from "./import-parser-sandbox.js";
import type { ImportArtifactRead } from "./import-artifact.js";

/** Diagnostic timings of the two parser passes (T-002). `streamMs` overlaps the sink's own work (inserts). */
export type MaterializationStats = {
  downloadMs: number; countMs: number; countChildCpuMs?: number; streamMs: number; streamChildCpuMs?: number;
  childMaxRssKiB?: number; decodeMs: number;
  /** True when the rows came from the analysis artifact rather than the workbook (T-007 step 2). */
  fromArtifact: boolean;
};

export type MaterializationColumn = {
  sourceOrdinal: number;
  action: "MAP" | "CREATE";
  fieldId: string;
  canonicalType: NorthDatasetFieldType;
  nullable: boolean;
};

export type MaterializedRow = Record<string, string | number | boolean | null>;

/**
 * One streaming pass over the pinned object version delivers bounded batches, in source order, to `rows`. The next
 * batch is not read until the previous `rows` promise settles (the child blocks on a full pipe); a rejection stops the
 * child. Every row is coerced and validated in that pass, so a bad workbook still fails the call; the caller's
 * transaction is what keeps already-delivered rows invisible (T-007).
 *
 * With `validateFirst` (NORTH_IMPORT_VALIDATE_BEFORE_WRITE=true, the pre-T-007 behaviour) a validating pass runs first
 * and discards its output, so a bad workbook fails before any row is delivered; `begin` then runs between the passes.
 */
export type DatasetImportMaterializationSink = {
  begin?(summary: { parserVersion: string; rowCount: number; skippedDuplicates: number }): Promise<void>;
  rows(batch: MaterializedRow[]): Promise<void>;
};

export type DatasetImportMaterializer = {
  materialize(
    input: {
      storageKey: string;
      storageVersionId: string;
      sheetOrdinal: number;
      headerRow: number;
      columns: MaterializationColumn[];
      duplicates?: "KEEP" | "SKIP_EXACT";
      signal: AbortSignal;
      /** Verified artifact of this job's sheet; when it cannot be used before any row is delivered, the workbook is parsed. */
      artifact?: ImportArtifactRead;
    },
    sink: DatasetImportMaterializationSink,
  ): Promise<{ parserVersion: string; rowCount: number; skippedDuplicates?: number; maxRssKiB?: number; stats?: MaterializationStats }>;
};

type Summary = { parserVersion: string; rowCount: number; skippedDuplicates: number; maxRssKiB?: number; cpuMs?: number };
const MAXIMUM_LINE_BYTES = 16 * 1024 * 1024;

export class StreamingDatasetImportMaterializer implements DatasetImportMaterializer {
  constructor(
    private readonly storage: ObjectStorage,
    private readonly limits: DatasetImportLimits = datasetImportLimits(),
    private readonly validateFirst = process.env.NORTH_IMPORT_VALIDATE_BEFORE_WRITE === "true",
  ) {}

  async materialize(input: Parameters<DatasetImportMaterializer["materialize"]>[0], sink: DatasetImportMaterializationSink) {
    if (input.artifact) {
      let delivered = 0;
      try {
        return await this.pass(input, { ...sink, rows: (batch) => { delivered += batch.length; return sink.rows(batch); } }, input.artifact);
      } catch (error) {
        // Missing, unverifiable or stale artifact: the workbook is the source of truth. Once rows went out, errors stand.
        if (delivered || input.signal.aborted || !(error instanceof DomainError && error.code.startsWith("IMPORT_ARTIFACT_"))) throw error;
      }
    }
    return this.pass(input, sink);
  }

  private async pass(input: Parameters<DatasetImportMaterializer["materialize"]>[0], sink: DatasetImportMaterializationSink, artifact?: ImportArtifactRead) {
    const source = artifact ? { storageKey: artifact.key, storageVersionId: artifact.versionId, signal: input.signal, expected: artifact } : input;
    const sandbox = await createParserSandbox(this.storage, source, this.limits, "materialization", "IMPORT_MATERIALIZER_SANDBOX_UNAVAILABLE").catch((error: unknown) => {
      if (input.signal.aborted) throw error;
      if (artifact) throw new DomainError(503, "IMPORT_ARTIFACT_UNAVAILABLE", "Import artifact is unavailable");
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
    });
    try {
      const mappingPath = await sandbox.writeMapping({ sheetOrdinal: input.sheetOrdinal, headerRow: input.headerRow, duplicates: input.duplicates ?? "KEEP", columns: input.columns, ...(artifact ? { artifact: { parserVersion: artifact.parserVersion } } : {}) });
      const decode = { ms: 0 };
      let countMs = 0;
      let counted: Awaited<ReturnType<StreamingDatasetImportMaterializer["run"]>> | undefined;
      if (this.validateFirst) {
        const started = performance.now();
        counted = await this.run(sandbox, "count", mappingPath, input.signal, async () => {}, decode);
        countMs = performance.now() - started;
        await sink.begin?.({ parserVersion: counted.parserVersion, rowCount: counted.rowCount, skippedDuplicates: counted.skippedDuplicates });
      }
      const started = performance.now();
      const streamed = await this.run(sandbox, "materialize", mappingPath, input.signal, (rows) => sink.rows(rows), decode);
      const streamMs = performance.now() - started;
      if (counted && (streamed.rowCount !== counted.rowCount || streamed.skippedDuplicates !== counted.skippedDuplicates)) throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
      const stats: MaterializationStats = {
        downloadMs: sandbox.downloadMs, countMs, countChildCpuMs: counted?.cpuMs, streamMs, streamChildCpuMs: streamed.cpuMs,
        childMaxRssKiB: Math.max(counted?.maxRssKiB ?? 0, streamed.maxRssKiB ?? 0) || undefined, decodeMs: decode.ms, fromArtifact: Boolean(artifact),
      };
      return { ...streamed, stats };
    } finally {
      await sandbox.cleanup();
    }
  }

  private async run(sandbox: ParserSandbox, mode: "count" | "materialize", mappingPath: string, signal: AbortSignal, onRows: (rows: MaterializedRow[]) => Promise<void>, decode = { ms: 0 }): Promise<Summary> {
    const child = sandbox.start(mode, mappingPath);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, this.limits.materializationTimeoutMilliseconds);
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    const closed = new Promise<number | null>((resolve) => { child.once("close", resolve); child.once("error", () => resolve(null)); });
    let failureCode: string | undefined;
    let summary: Summary | undefined;
    let received = 0;
    let rowCount = 0;
    const outputCeiling = this.limits.maximumOutputBytes + MAXIMUM_LINE_BYTES;
    try {
      const decoder = new StringDecoder("utf8");
      let carry = "";
      const handle = async (line: string) => {
        if (!line) return;
        const decodeStarted = performance.now();
        const message = JSON.parse(line) as { ok?: boolean; code?: string; done?: boolean; rows?: MaterializedRow[]; parserVersion?: string; rowCount?: number; skippedDuplicates?: number; maxRssKiB?: number; cpuMs?: number };
        decode.ms += performance.now() - decodeStarted;
        if (message.ok === false) failureCode = message.code ?? "IMPORT_MATERIALIZATION_FAILED";
        else if (message.done && message.parserVersion && typeof message.rowCount === "number") summary = { parserVersion: message.parserVersion, rowCount: message.rowCount, skippedDuplicates: message.skippedDuplicates ?? 0, maxRssKiB: message.maxRssKiB, cpuMs: message.cpuMs };
        else if (Array.isArray(message.rows)) {
          rowCount += message.rows.length;
          if (rowCount > this.limits.maximumRows) throw new DomainError(422, "IMPORT_ROW_LIMIT_EXCEEDED", "Workbook exceeds the allowed row count");
          await onRows(message.rows);
        }
      };
      for await (const chunk of child.stdout) {
        received += (chunk as Buffer).byteLength;
        if (received > outputCeiling) throw new DomainError(422, "IMPORT_MATERIALIZER_OUTPUT_LIMIT", "Workbook materialization exceeded its output limit");
        carry += decoder.write(chunk as Buffer);
        for (let newline = carry.indexOf("\n"); newline >= 0; newline = carry.indexOf("\n")) {
          const line = carry.slice(0, newline);
          carry = carry.slice(newline + 1);
          await handle(line);
        }
        if (carry.length > MAXIMUM_LINE_BYTES) throw new DomainError(422, "IMPORT_MATERIALIZER_OUTPUT_LIMIT", "Workbook materialization exceeded its output limit");
      }
      await handle(carry + decoder.end());
    } catch (error) {
      child.kill("SIGKILL");
      await closed;
      if (signal.aborted) throw signal.reason ?? new Error("materialization aborted");
      if (error instanceof SyntaxError) throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
    const code = await closed;
    if (signal.aborted) throw signal.reason ?? new Error("materialization aborted");
    if (timedOut) throw new DomainError(422, "IMPORT_PARSE_TIMEOUT", "Workbook materialization exceeded its time limit");
    if (failureCode) throw new DomainError(422, failureCode, "Workbook materialization failed");
    const done = summary as Summary | undefined;
    if (code !== 0 || !done || (mode === "materialize" && done.rowCount !== rowCount)) throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
    return done;
  }
}
