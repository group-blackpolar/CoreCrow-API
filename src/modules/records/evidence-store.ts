import { Readable } from "node:stream";
import { clamAvConfigurationFromEnvironment, scanClamAvInstream } from "../../infrastructure/clamav.js";
import { objectStorageFromEnvironment, type ObjectStorage } from "../../infrastructure/object-storage-env.js";
import { fail } from "../../shared/errors.js";

export const EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;
export const EVIDENCE_MAX_FILES = 20;

type Scan = (data: Buffer) => Promise<"CLEAN" | "INFECTED">;

/** Scans before anything is stored, so unscanned bytes never reach the bucket. Fails closed when no scanner is configured. */
const clamScan: Scan = async (data) => {
  const configuration = clamAvConfigurationFromEnvironment(EVIDENCE_MAX_BYTES);
  if (!configuration) fail(503, "MALWARE_SCANNER_UNAVAILABLE", "File scanning is not configured");
  try {
    return await scanClamAvInstream(configuration, { size: data.byteLength, openPrivateRead: async () => Readable.from([data]), signal: AbortSignal.timeout(60_000) });
  } catch {
    return fail(503, "MALWARE_SCANNER_UNAVAILABLE", "File scanning is unavailable");
  }
};

export const evidenceStore: { storage: ObjectStorage; scan: Scan } = { storage: objectStorageFromEnvironment(), scan: clamScan };
/** Tests and the local development stack replace storage and scanner; production never calls this. */
export const configureEvidenceStore = (overrides: Partial<typeof evidenceStore>) => void Object.assign(evidenceStore, overrides);

/** The file signature decides the type; the declared header is never trusted. */
export function sniffMime(data: Buffer): "image/jpeg" | "image/png" | "image/webp" | "application/pdf" | null {
  if (data.length < 12) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (data.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  return null;
}
