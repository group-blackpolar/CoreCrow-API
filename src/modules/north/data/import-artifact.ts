import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { ObjectStorage } from "../../../infrastructure/object-storage.js";
import { Prisma } from "../../../lib/database.js";
import { transaction } from "../../../shared/transaction.js";

/**
 * T-007 step 2 (ADR-DE2-001 §7): the analysis child writes each sheet's rows once, typed and losslessly encoded, and
 * materialization applies the mapping to that artifact instead of parsing the workbook again. The artifact is private
 * customer data in the import bucket (no presigned URL, no content in logs), pinned by version and SHA-256, verified on
 * every read, and only ever produced from the exact object version that security approved.
 *
 * Rollback: NORTH_IMPORT_ARTIFACT=false (analysis writes none, materialization ignores any and parses the workbook).
 */
export const importArtifactEnabled = (environment: NodeJS.ProcessEnv = process.env) => environment.NORTH_IMPORT_ARTIFACT !== "false";

export type ImportArtifactSheet = { sheetOrdinal: number; key: string; versionId: string; sha256: string; bytes: number };
/** Stored in `NorthDatasetImportJob.artifact`; never returned by the API. */
export type ImportArtifact = { format: 1; organizationId: string; importId: string; storageVersionId: string; parserVersion: string; sheets: ImportArtifactSheet[] };
export type ImportArtifactRead = ImportArtifactSheet & { parserVersion: string };

export const importArtifactPrefix = (organizationId: string, importId: string) => `artifacts/${organizationId}/${importId}/`;

/** The artifact of `sheetOrdinal` only when its identity is exactly this job's: organization, import and pinned object version. */
export function importArtifactFor(value: unknown, job: { id: string; organizationId: string; storageVersionId: string }, sheetOrdinal: number): ImportArtifactRead | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const artifact = value as Partial<ImportArtifact>;
  if (artifact.format !== 1 || artifact.organizationId !== job.organizationId || artifact.importId !== job.id || artifact.storageVersionId !== job.storageVersionId
    || typeof artifact.parserVersion !== "string" || !Array.isArray(artifact.sheets)) return undefined;
  const sheet = artifact.sheets.find((entry) => entry?.sheetOrdinal === sheetOrdinal);
  if (!sheet || typeof sheet.key !== "string" || !sheet.key.startsWith(importArtifactPrefix(job.organizationId, job.id)) || typeof sheet.versionId !== "string" || !sheet.versionId
    || typeof sheet.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sheet.sha256) || !Number.isSafeInteger(sheet.bytes) || sheet.bytes <= 0) return undefined;
  return { sheetOrdinal, key: sheet.key, versionId: sheet.versionId, sha256: sheet.sha256, bytes: sheet.bytes, parserVersion: artifact.parserVersion };
}

export function importArtifactObjects(value: unknown): Array<{ key: string; versionId: string }> {
  const sheets = value && typeof value === "object" && !Array.isArray(value) ? (value as Partial<ImportArtifact>).sheets : undefined;
  return Array.isArray(sheets) ? sheets.filter((sheet) => typeof sheet?.key === "string" && typeof sheet.versionId === "string").map(({ key, versionId }) => ({ key, versionId })) : [];
}

/** Removes the exact artifact versions (not just a delete marker). True when every one is gone. */
export async function deleteImportArtifacts(storage: ObjectStorage, objects: Array<{ key: string; versionId: string }>) {
  const results = await Promise.allSettled(objects.map(({ key, versionId }) => storage.delete(key, versionId)));
  return results.every((result) => result.status === "fulfilled");
}

export async function fileSha256(path: string) {
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) { bytes += (chunk as Buffer).byteLength; digest.update(chunk as Buffer); }
  return { sha256: digest.digest("hex"), bytes };
}

const SWEEP_INTERVAL_MILLISECONDS = 60_000;
/** Kept a day after the job ends, as the ADR says, so a failed import can still be diagnosed. */
const RETENTION_MILLISECONDS = 24 * 60 * 60_000;
let lastSweep = 0;

/** Deletes the artifacts of jobs that ended more than a day ago; at most once a minute per process, 20 jobs at a time. */
export async function sweepImportArtifacts(storage: ObjectStorage, now = new Date()) {
  if (now.getTime() - lastSweep < SWEEP_INTERVAL_MILLISECONDS) return 0;
  lastSweep = now.getTime();
  const jobs = await transaction((tx) => tx.northDatasetImportJob.findMany({
    where: { artifact: { not: Prisma.DbNull }, status: { in: ["SUCCEEDED", "FAILED", "CANCELLED", "REJECTED"] }, completedAt: { lte: new Date(now.getTime() - RETENTION_MILLISECONDS) } },
    select: { id: true, artifact: true }, orderBy: { completedAt: "asc" }, take: 20,
  }));
  let swept = 0;
  for (const job of jobs) {
    // A failed delete keeps the reference, so the next sweep retries it.
    if (!(await deleteImportArtifacts(storage, importArtifactObjects(job.artifact)))) continue;
    await transaction((tx) => tx.northDatasetImportJob.update({ where: { id: job.id }, data: { artifact: Prisma.DbNull } }));
    swept += 1;
  }
  return swept;
}

/** Test hook: lets the next sweep run regardless of the interval. */
export function resetImportArtifactSweep() { lastSweep = 0; }
