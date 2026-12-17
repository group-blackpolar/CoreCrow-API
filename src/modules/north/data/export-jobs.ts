import { randomUUID } from "node:crypto";
import { fail } from "../../../shared/errors.js";

export type ExportFile = { format: "csv" | "xlsx"; filename: string; mime: string; total: number; rows: number; data: Buffer };
export type ExportJob = {
  id: string; userId: string; organizationId: string; startedAt: number;
  status: "RUNNING" | "DONE" | "FAILED";
  file?: ExportFile; error?: { code: string; message: string }; expiresAt?: number;
};

/** A finished file stays available this long, so a dropped connection can ask again. */
export const EXPORT_JOB_TTL_MS = 15 * 60_000;
/** Every export is one long aggregate: more than this at once would only slow dashboards down. */
export const MAX_EXPORT_JOBS = 2;

const jobs = new Map<string, ExportJob>();

function sweep(now: number) {
  for (const [id, job] of jobs) if (job.expiresAt !== undefined && job.expiresAt <= now) jobs.delete(id);
}

/**
 * Runs an export in the background and answers with its id at once, so no request stays open for the minute a large export
 * needs (the proxy in front of the API drops a request after 100 s). One job per person; their previous result is replaced.
 * In-process on purpose (ponytail: a deploy forgets running jobs and the reader starts the export again; move to a table if jobs must survive restarts).
 */
export function startExportJob(userId: string, organizationId: string, work: () => Promise<ExportFile>, now = Date.now()): string {
  sweep(now);
  for (const [id, job] of jobs) {
    if (job.userId !== userId) continue;
    if (job.status === "RUNNING") fail(429, "EXPORT_IN_PROGRESS", "Another export is still running");
    jobs.delete(id);
  }
  if ([...jobs.values()].filter((job) => job.status === "RUNNING").length >= MAX_EXPORT_JOBS) fail(429, "EXPORT_BUSY", "Other exports are being prepared; try again in a minute");
  const job: ExportJob = { id: randomUUID(), userId, organizationId, startedAt: now, status: "RUNNING" };
  jobs.set(job.id, job);
  void work().then(
    (file) => { job.file = file; job.status = "DONE"; job.expiresAt = Date.now() + EXPORT_JOB_TTL_MS; },
    (error: { code?: string; message?: string; statusCode?: number }) => {
      job.status = "FAILED"; job.expiresAt = Date.now() + EXPORT_JOB_TTL_MS;
      // A DomainError carries a message meant for the reader; anything else is not exposed.
      job.error = error?.statusCode && error.statusCode < 500 && error.code ? { code: error.code, message: error.message ?? "" } : { code: error?.code ?? "EXPORT_FAILED", message: "The export could not be completed" };
    },
  );
  return job.id;
}

/** The caller's own job. Anyone else's id, an unknown id and an expired one are the same 404. */
export function readExportJob(userId: string, organizationId: string, id: string, now = Date.now()): ExportJob {
  sweep(now);
  const job = jobs.get(id);
  if (!job || job.userId !== userId || job.organizationId !== organizationId) fail(404, "NOT_FOUND", "Export not found");
  return job;
}

export const exportJobCount = () => jobs.size;
