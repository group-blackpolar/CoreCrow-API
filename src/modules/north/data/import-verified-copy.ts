import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Transform, type Readable } from "node:stream";
import { DomainError } from "../../../shared/errors.js";

/**
 * Re-reads the security worker's private copy and proves, while streaming, that it still holds exactly the verified
 * bytes (T-008). The stream fails at its end, before the consumer can report success, if the size or SHA-256 differ,
 * so a scan or validation result can never apply to bytes other than the ones whose checksum was verified.
 */
export function openVerifiedCopy(path: string, expected: { size: number; sha256: string }): Readable {
  const digest = createHash("sha256");
  let size = 0;
  const verifier = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength;
      if (size > expected.size) return callback(modified());
      digest.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      callback(size === expected.size && digest.digest("hex") === expected.sha256 ? null : modified());
    },
  });
  const source = createReadStream(path);
  source.once("error", (error) => verifier.destroy(error));
  return source.pipe(verifier);
}

function modified() {
  return new DomainError(503, "IMPORT_LOCAL_COPY_MODIFIED", "The private import copy changed after verification");
}

export type VerifiedCopy = { path: string; size: number; sha256: string };
type Handoff = VerifiedCopy & { directory: string; storageKey: string; storageVersionId: string; timer: NodeJS.Timeout };

/** How long an approved copy waits for the analysis lane, and how many may wait at once (disk ≤ count × max upload). */
export const VERIFIED_COPY_HANDOFF = { ttlMilliseconds: 15 * 60_000, maxEntries: 4 };
const handoffs = new Map<string, Handoff>();

/**
 * T-008b: after the security stage APPROVES a job, its private verified copy is handed to the analysis lane of the same
 * process instead of being deleted, so analysis does not download the object again. The handoff lives only in this
 * process's memory (no shared path to guess or plant), is bound to the job's pinned object version, expires, and is
 * capped. Returns false when not retained; the caller then deletes the directory as before.
 */
export function retainVerifiedCopy(jobId: string, copy: VerifiedCopy & { directory: string; storageKey: string; storageVersionId: string }) {
  void releaseVerifiedCopy(jobId);
  if (handoffs.size >= VERIFIED_COPY_HANDOFF.maxEntries) return false;
  const timer = setTimeout(() => void releaseVerifiedCopy(jobId), VERIFIED_COPY_HANDOFF.ttlMilliseconds);
  timer.unref();
  handoffs.set(jobId, { ...copy, timer });
  return true;
}

/**
 * Hands the copy to its single consumer and forgets it. It is returned only for the same job, object key, pinned
 * version and the checksum and size the database holds; otherwise it is deleted and the caller downloads as before.
 * The consumer must read it through openVerifiedCopy and call release() when done.
 */
export function takeVerifiedCopy(jobId: string, expected: { storageKey: string; storageVersionId: string; sha256: string; size: number }) {
  const entry = handoffs.get(jobId);
  if (!entry) return undefined;
  handoffs.delete(jobId);
  clearTimeout(entry.timer);
  const release = () => rm(entry.directory, { recursive: true, force: true });
  if (entry.storageKey !== expected.storageKey || entry.storageVersionId !== expected.storageVersionId || entry.sha256 !== expected.sha256 || entry.size !== expected.size) {
    void release();
    return undefined;
  }
  return { path: entry.path, size: entry.size, sha256: entry.sha256, release };
}

async function releaseVerifiedCopy(jobId: string) {
  const entry = handoffs.get(jobId);
  if (!entry) return;
  handoffs.delete(jobId);
  clearTimeout(entry.timer);
  await rm(entry.directory, { recursive: true, force: true });
}

/** Deletes every waiting copy (graceful shutdown). */
export async function releaseAllVerifiedCopies() {
  await Promise.all([...handoffs.keys()].map(releaseVerifiedCopy));
}
