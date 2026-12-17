// T-008b: analysis reuses the security stage's approved private copy instead of downloading the object again.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { StreamingDatasetImportAnalyzer } from "../src/modules/north/data/import-analysis-parser.js";
import { VERIFIED_COPY_HANDOFF, releaseAllVerifiedCopies, retainVerifiedCopy, takeVerifiedCopy } from "../src/modules/north/data/import-verified-copy.js";
import { DomainError } from "../src/shared/errors.js";
import { baseParts, generatedSheet, writeXlsx } from "./support/xlsx-fixtures.js";

const scratch = mkdtempSync(join(tmpdir(), "verified-copy-test-"));
test.after(async () => { await releaseAllVerifiedCopies(); rmSync(scratch, { recursive: true, force: true }); });
const signal = () => new AbortController().signal;
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const code = (expected: string) => (error: unknown) => error instanceof DomainError && error.code === expected;

/** Object storage that serves `path` and counts reads. */
function countingStorage(path: string) {
  const storage = { reads: 0, async openPrivateRead() { storage.reads += 1; return Readable.from(readFileSync(path)); } };
  return storage;
}

/** A private copy the way the security stage leaves it: its own directory holding `verified.bin`. */
function securityCopy(source: string) {
  const directory = mkdtempSync(join(tmpdir(), "corecrow-import-security-"));
  const path = join(directory, "verified.bin");
  copyFileSync(source, path);
  return { directory, path, size: readFileSync(path).byteLength, sha256: sha256(path) };
}

test("analysis of the verified copy reads object storage zero times and equals the downloaded analysis", async () => {
  const workbook = await writeXlsx(scratch, "same.xlsx", baseParts({ sheetXml: generatedSheet(2_000) }));
  const downloaded = countingStorage(workbook);
  const viaStorage = await new StreamingDatasetImportAnalyzer(downloaded as never).analyze({ storageKey: "k", storageVersionId: "v", signal: signal() });
  assert.equal(downloaded.reads, 1);
  assert.equal(viaStorage.stats.source, "storage");

  const reused = countingStorage(workbook);
  const viaCopy = await new StreamingDatasetImportAnalyzer(reused as never).analyze({ storageKey: "k", storageVersionId: "v", signal: signal(), verifiedCopy: securityCopy(workbook) });
  assert.equal(reused.reads, 0, "no second download");
  assert.equal(viaCopy.stats.source, "verifiedCopy");
  assert.deepEqual(viaCopy.workbook, viaStorage.workbook);
  assert.equal(viaCopy.parserVersion, viaStorage.parserVersion);
});

test("a copy changed after approval never reaches the parser child", async () => {
  const workbook = await writeXlsx(scratch, "tamper.xlsx", baseParts({ sheetXml: generatedSheet(50) }));
  const analyze = (verifiedCopy: ReturnType<typeof securityCopy>) =>
    new StreamingDatasetImportAnalyzer(countingStorage(workbook) as never).analyze({ storageKey: "k", storageVersionId: "v", signal: signal(), verifiedCopy });

  const grown = securityCopy(workbook);
  appendFileSync(grown.path, "x");
  await assert.rejects(analyze(grown), code("IMPORT_LOCAL_COPY_MODIFIED"));

  const flipped = securityCopy(workbook);
  const bytes = readFileSync(flipped.path);
  bytes[bytes.length - 1]! ^= 0xff; // same size, different content
  writeFileSync(flipped.path, bytes);
  await assert.rejects(analyze(flipped), code("IMPORT_LOCAL_COPY_MODIFIED"));

  const truncated = securityCopy(workbook);
  writeFileSync(truncated.path, readFileSync(truncated.path).subarray(0, 100));
  await assert.rejects(analyze(truncated), code("IMPORT_LOCAL_COPY_MODIFIED"));
});

test("the handoff is single-use and bound to the job's object version, checksum and size", async () => {
  const workbook = await writeXlsx(scratch, "bind.xlsx", baseParts({ sheetXml: generatedSheet(10) }));
  const identity = (copy: ReturnType<typeof securityCopy>) => ({ storageKey: "key", storageVersionId: "v1", sha256: copy.sha256, size: copy.size });

  const exact = securityCopy(workbook);
  assert.equal(retainVerifiedCopy("job-exact", { ...exact, storageKey: "key", storageVersionId: "v1" }), true);
  const taken = takeVerifiedCopy("job-exact", identity(exact));
  assert.equal(taken?.path, exact.path);
  assert.equal(takeVerifiedCopy("job-exact", identity(exact)), undefined, "single use");
  await taken!.release();
  assert.equal(existsSync(exact.directory), false);

  for (const [label, mismatch] of [["version", { storageVersionId: "v2" }], ["key", { storageKey: "other" }], ["checksum", { sha256: "0".repeat(64) }], ["size", { size: 1 }]] as const) {
    const copy = securityCopy(workbook);
    retainVerifiedCopy(`job-${label}`, { ...copy, storageKey: "key", storageVersionId: "v1" });
    assert.equal(takeVerifiedCopy(`job-${label}`, { ...identity(copy), ...mismatch }), undefined, `${label} mismatch is refused`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(copy.directory), false, `${label} mismatch deletes the copy`);
  }
  assert.equal(takeVerifiedCopy("unknown-job", identity(exact)), undefined);
});

test("waiting copies are capped and deleted on shutdown", async () => {
  const workbook = await writeXlsx(scratch, "cap.xlsx", baseParts({ sheetXml: generatedSheet(10) }));
  const copies = Array.from({ length: VERIFIED_COPY_HANDOFF.maxEntries + 1 }, () => securityCopy(workbook));
  const retained = copies.map((copy, index) => retainVerifiedCopy(`cap-${index}`, { ...copy, storageKey: "key", storageVersionId: "v1" }));
  assert.deepEqual(retained, [...Array(VERIFIED_COPY_HANDOFF.maxEntries).fill(true), false], "over the cap the caller deletes as before");
  rmSync(copies.at(-1)!.directory, { recursive: true, force: true });
  await releaseAllVerifiedCopies();
  for (const copy of copies) assert.equal(existsSync(copy.directory), false);
});

test("a copy no analysis claims is deleted when its handoff expires", async () => {
  const workbook = await writeXlsx(scratch, "ttl.xlsx", baseParts({ sheetXml: generatedSheet(10) }));
  const ttl = VERIFIED_COPY_HANDOFF.ttlMilliseconds;
  VERIFIED_COPY_HANDOFF.ttlMilliseconds = 20;
  try {
    const copy = securityCopy(workbook);
    retainVerifiedCopy("ttl-job", { ...copy, storageKey: "key", storageVersionId: "v1" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(existsSync(copy.directory), false);
    assert.equal(takeVerifiedCopy("ttl-job", { storageKey: "key", storageVersionId: "v1", sha256: copy.sha256, size: copy.size }), undefined);
  } finally { VERIFIED_COPY_HANDOFF.ttlMilliseconds = ttl; }
});
