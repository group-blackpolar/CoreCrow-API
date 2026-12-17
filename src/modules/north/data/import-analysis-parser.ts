import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { ObjectStorage } from "../../../infrastructure/object-storage.js";
import { DomainError } from "../../../shared/errors.js";
import type { DatasetImportWorkbookAnalysis } from "./import-analysis-types.js";
import { datasetImportLimits, type DatasetImportLimits } from "./import-limits.js";
import { createParserSandbox, type ParserSandbox } from "./import-parser-sandbox.js";
import { deleteImportArtifacts, fileSha256, type ImportArtifactSheet } from "./import-artifact.js";

/** Artifacts uploaded by this analysis (T-007). `discard()` removes them if the analysis result is not persisted. */
export type AnalyzedArtifact = { sheets: ImportArtifactSheet[]; discard(): Promise<void> };

export type DatasetImportAnalyzer = {
  /** With `artifactPrefix` the child also writes the normalized artifact of every sheet and it is stored under that prefix. */
  analyze(input: { storageKey: string; storageVersionId: string; signal: AbortSignal; artifactPrefix?: string }): Promise<{ parserVersion: string; workbook: DatasetImportWorkbookAnalysis; stats?: ParserStats; artifact?: AnalyzedArtifact }>;
};

/** Diagnostic timings of one parser run (T-002); never part of the analysis result that is stored. */
export type ParserStats = { downloadMs: number; childWallMs: number; childCpuMs?: number; childMaxRssKiB?: number; artifactUploadMs?: number; artifactBytes?: number };

const MAXIMUM_ANALYSIS_OUTPUT_BYTES = 8 * 1024 * 1024;

export class StreamingDatasetImportAnalyzer implements DatasetImportAnalyzer {
  constructor(private readonly storage: ObjectStorage, private readonly limits: DatasetImportLimits = datasetImportLimits()) {}

  async analyze(input: { storageKey: string; storageVersionId: string; signal: AbortSignal; artifactPrefix?: string }) {
    const sandbox = await createParserSandbox(this.storage, input, this.limits, "analysis", "IMPORT_ANALYZER_SANDBOX_UNAVAILABLE").catch((error: unknown) => {
      if (error instanceof DomainError || input.signal.aborted) throw error;
      throw new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is unavailable");
    });
    try {
      const analyzed = await new Promise<{ parserVersion: string; workbook: DatasetImportWorkbookAnalysis; stats: ParserStats; wroteArtifact: boolean }>((resolve, reject) => {
        const childStarted = performance.now();
        const child = sandbox.start(input.artifactPrefix ? "analyze-artifact" : "analyze");
        const output: Buffer[] = [];
        let outputBytes = 0;
        let outputExceeded = false;
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, this.limits.analysisTimeoutMilliseconds);
        const abort = () => child.kill("SIGKILL");
        input.signal.addEventListener("abort", abort, { once: true });
        child.stdout.on("data", (chunk: Buffer) => {
          outputBytes += chunk.byteLength;
          if (outputBytes > MAXIMUM_ANALYSIS_OUTPUT_BYTES) { outputExceeded = true; child.kill("SIGKILL"); return; }
          output.push(chunk);
        });
        child.once("error", reject);
        child.once("close", (code: number | null) => {
          clearTimeout(timeout); input.signal.removeEventListener("abort", abort);
          if (input.signal.aborted) return reject(input.signal.reason ?? new Error("analysis aborted"));
          if (timedOut) return reject(new DomainError(422, "IMPORT_PARSE_TIMEOUT", "Workbook analysis exceeded its time limit"));
          if (outputExceeded) return reject(new DomainError(503, "IMPORT_ANALYZER_OUTPUT_LIMIT", "Workbook analyzer response exceeded its limit"));
          try {
            const parsed = JSON.parse(Buffer.concat(output).toString("utf8")) as { ok: boolean; code?: string; parserVersion?: string; workbook?: DatasetImportWorkbookAnalysis; artifact?: boolean; cpuMs?: number; maxRssKiB?: number };
            const stats = { downloadMs: sandbox.downloadMs, childWallMs: performance.now() - childStarted, childCpuMs: parsed.cpuMs, childMaxRssKiB: parsed.maxRssKiB };
            if (code === 0 && parsed.ok && parsed.parserVersion && parsed.workbook) resolve({ parserVersion: parsed.parserVersion, workbook: parsed.workbook, stats, wroteArtifact: parsed.artifact === true });
            else reject(new DomainError(422, parsed.code ?? "IMPORT_ANALYZER_FAILED", "Workbook analysis failed"));
          } catch { reject(new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is unavailable")); }
        });
      });
      const { wroteArtifact, ...result } = analyzed;
      if (!input.artifactPrefix || !wroteArtifact) return result;
      const uploadStarted = performance.now();
      const artifact = await this.storeArtifacts(sandbox, input.artifactPrefix, result);
      result.stats.artifactUploadMs = performance.now() - uploadStarted;
      result.stats.artifactBytes = artifact?.sheets.reduce((total, sheet) => total + sheet.bytes, 0);
      return { ...result, artifact };
    } catch (error) {
      if (error instanceof DomainError || input.signal.aborted) throw error;
      throw new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is unavailable");
    } finally {
      await sandbox.cleanup();
    }
  }

  /**
   * Uploads one artifact per sheet with its SHA-256 (checked again by the store and on every read). Best effort: on any
   * failure the uploaded versions are removed and the analysis goes on without an artifact.
   */
  private async storeArtifacts(sandbox: ParserSandbox, prefix: string, analyzed: { parserVersion: string; workbook: DatasetImportWorkbookAnalysis }): Promise<AnalyzedArtifact | undefined> {
    const sheets: ImportArtifactSheet[] = [];
    const discard = async () => { await deleteImportArtifacts(this.storage, sheets); };
    try {
      for (const { ordinal } of analyzed.workbook.sheets) {
        // The child has exited; it could still have left a link in spill/ pointing elsewhere: upload regular files only.
        if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new Error("invalid sheet ordinal");
        const path = join(sandbox.spill, `artifact-${ordinal}.tsv.gz`);
        if (!(await lstat(path)).isFile()) throw new Error("artifact is not a regular file");
        const { sha256, bytes } = await fileSha256(path);
        // ADR §7 bound: never more than twice the expanded workbook limit.
        if (bytes > 2 * this.limits.maximumUncompressedBytes) throw new Error("artifact too large");
        const key = `${prefix}${analyzed.parserVersion}/${ordinal}.tsv.gz`;
        const { versionId } = await this.storage.writeFile({ key, mime: "application/gzip", path, bytes, sha256 });
        sheets.push({ sheetOrdinal: ordinal, key, versionId, sha256, bytes });
      }
      return { sheets, discard };
    } catch {
      await discard();
      return undefined;
    }
  }
}

export class UnconfiguredDatasetImportAnalyzer implements DatasetImportAnalyzer {
  analyze(): Promise<never> { return Promise.reject(new DomainError(503, "IMPORT_ANALYZER_UNAVAILABLE", "Workbook analyzer is not configured")); }
}
