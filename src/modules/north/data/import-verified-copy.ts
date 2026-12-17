import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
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
