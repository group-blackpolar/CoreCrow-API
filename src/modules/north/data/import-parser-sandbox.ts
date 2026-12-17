import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ObjectStorage } from "../../../infrastructure/object-storage.js";
import { DomainError } from "../../../shared/errors.js";
import type { DatasetImportLimits } from "./import-limits.js";

export type ParserChild = ChildProcessByStdio<null, Readable, null>;

export type ParserSandbox = {
  start(mode: "analyze" | "analyze-artifact" | "materialize" | "count", mappingPath?: string): ParserChild;
  /** The only directory the child may write to; `analyze-artifact` leaves its artifacts here. */
  spill: string;
  mappingPath(): string;
  writeMapping(value: unknown): Promise<string>;
  cleanup(): Promise<void>;
  /** Time spent copying the pinned object into the sandbox (T-002). */
  downloadMs: number;
};

/**
 * Downloads the pinned object version into a private temp directory and prepares a Node permission-model child
 * that can read only that directory, `node_modules` and the parser sources, and write only to its spill directory.
 * With `expected` the object is a normalized artifact (T-007): its size and SHA-256 are checked before the child starts,
 * and a mismatch fails with IMPORT_ARTIFACT_INVALID.
 */
export async function createParserSandbox(
  storage: ObjectStorage,
  input: { storageKey: string; storageVersionId: string; signal: AbortSignal; expected?: { sha256: string; bytes: number } },
  limits: DatasetImportLimits,
  label: string,
  unavailableCode: string,
): Promise<ParserSandbox> {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (!(major! > 22 || (major === 22 && minor! >= 13)) || !process.allowedNodeEnvironmentFlags.has("--permission"))
    throw new DomainError(503, unavailableCode, "Workbook parser sandbox requires Node 22.13 or newer");
  const directory = await mkdtemp(join(tmpdir(), `corecrow-xlsx-${label}-`));
  await chmod(directory, 0o700);
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    const file = join(directory, input.expected ? "artifact.tsv.gz" : "approved.xlsx");
    const spill = join(directory, "spill");
    const limitsFile = join(directory, "limits.json");
    await mkdir(spill, { mode: 0o700 });
    await writeFile(limitsFile, JSON.stringify(limits), { mode: 0o600 });
    const downloadStarted = performance.now();
    const digest = createHash("sha256");
    let bytes = 0;
    const measure = new Transform({ transform(chunk: Buffer, _encoding, callback) { bytes += chunk.byteLength; if (input.expected) digest.update(chunk); callback(null, chunk); } });
    await pipeline(await storage.openPrivateRead(input.storageKey, input.storageVersionId), measure, createWriteStream(file, { mode: 0o600 }), { signal: input.signal });
    if (input.expected && (bytes !== input.expected.bytes || digest.digest("hex") !== input.expected.sha256))
      throw new DomainError(503, "IMPORT_ARTIFACT_INVALID", "Import artifact failed verification");
    const downloadMs = performance.now() - downloadStarted;
    const child = fileURLToPath(new URL("./import-analysis-child.mjs", import.meta.url));
    const reader = fileURLToPath(new URL("./xlsx-stream-reader.mjs", import.meta.url));
    const readable = [directory, dirname(child), reader, await realpath(join(process.cwd(), "node_modules"))];
    const permissionArgs = [...readable.map((path) => `--allow-fs-read=${path}`), `--allow-fs-write=${spill}`];
    return {
      downloadMs,
      spill,
      mappingPath: () => join(directory, "mapping.json"),
      async writeMapping(value) {
        const path = join(directory, "mapping.json");
        await writeFile(path, JSON.stringify(value), { mode: 0o600 });
        return path;
      },
      start(mode, mappingPath) {
        return spawn(
          process.execPath,
          ["--permission", ...permissionArgs, `--max-old-space-size=${limits.parserMaxOldSpaceMiB}`, child, file, mode, mappingPath ?? "-", limitsFile, spill],
          { cwd: directory, env: {}, stdio: ["ignore", "pipe", "ignore"] },
        );
      },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
