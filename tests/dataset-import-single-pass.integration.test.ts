import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { baseParts, generatedSheet, writeXlsx } from "./support/xlsx-fixtures.js";

// T-007 equivalence: the single parser pass must persist exactly what the validate-first path (count pass + stream pass)
// persisted: same rows in the same order with the same values, same batch row count and same skipped duplicates.
// Needs an isolated, migrated PostgreSQL (TEST_DATABASE_URL=..._test). EQUIVALENCE_XLSX=<path> also runs a real workbook,
// mapping every column of its first sheet with the analyzer's inferred type.
test("single-pass materialization persists exactly what the validate-first path persisted", { skip: !process.env.TEST_DATABASE_URL, timeout: 1_800_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { prisma } = await import("../src/lib/database.js");
  const { NorthDatasetImportMaterializationWorker } = await import("../src/modules/north/data/import-materialization-worker.js");
  const { StreamingDatasetImportMaterializer } = await import("../src/modules/north/data/import-materialization-parser.js");
  const { StreamingDatasetImportAnalyzer } = await import("../src/modules/north/data/import-analysis-parser.js");
  const { datasetImportLimits } = await import("../src/modules/north/data/import-limits.js");
  const scratch = mkdtempSync(join(tmpdir(), "dataset-single-pass-"));
  t.after(async () => { await prisma.$disconnect(); rmSync(scratch, { recursive: true, force: true }); });

  const prefix = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { email: `${prefix}-single@blackpolar.test`, emailVerified: true } });
  const organization = await prisma.organization.create({ data: { name: `Single ${prefix}`, slug: `single-${prefix}` } });
  const membership = await prisma.membership.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });

  const compare = async (label: string, file: string, duplicates: "KEEP" | "SKIP_EXACT") => {
    const storage = { async openPrivateRead() { return createReadStream(file); } } as never;
    const analysis = await new StreamingDatasetImportAnalyzer(storage).analyze({ storageKey: "k", storageVersionId: "v", signal: new AbortController().signal });
    const sheet = analysis.workbook.sheets[0]!;
    const dataset = await prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: label }, slug: `${label}-${duplicates === "KEEP" ? "keep" : "skip"}`, createdBy: user.id } });
    const makeJob = async (definition: unknown[]) => {
      const job = await prisma.northDatasetImportJob.create({ data: {
        organizationId: organization.id, datasetId: dataset.id, requestedBy: user.id, requestedMembershipId: membership.id,
        idempotencyOperation: "DATASET_IMPORT_PREPARE", idempotencyKey: randomUUID(), requestHash: createHash("sha256").update(randomUUID()).digest("hex"), filename: "x.xlsx",
        declaredMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", declaredSize: 1n, declaredChecksum: "a".repeat(64),
        storageKey: `opaque/${prefix}/${randomUUID()}`, storageVersionId: "v1", status: "READY_TO_ACTIVATE", scanStatus: "APPROVED", confirmedAt: new Date(),
      } });
      const mapping = await prisma.northDatasetImportMappingVersion.create({ data: { organizationId: organization.id, datasetId: dataset.id, importId: job.id, version: 1, sheetOrdinal: 0, headerRow: 1, definition: { columns: definition, duplicates } as never, createdBy: user.id } });
      await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { activationMappingId: mapping.id, activationRequestedBy: user.id } });
      return job;
    };
    const run = async (jobId: string, validateFirst: boolean, writer: "legacy" | "copy" = "legacy") => {
      const worker = new NorthDatasetImportMaterializationWorker(`single-${prefix}`, new StreamingDatasetImportMaterializer(storage, datasetImportLimits(), validateFirst), { leaseMilliseconds: 900_000, heartbeatMilliseconds: 5_000, retryDelayMilliseconds: 1_000, writer });
      const started = Date.now();
      assert.equal(await worker.runOnce(), "SUCCEEDED");
      const seconds = (Date.now() - started) / 1000;
      const batch = await prisma.northDatasetImportBatch.findUniqueOrThrow({ where: { importId: jobId } });
      const [digest] = await prisma.$queryRaw<Array<{ rows: bigint; first: number; last: number; md5: string }>>`
        SELECT COUNT(*) AS rows, MIN("ordinal")::int AS first, MAX("ordinal")::int AS last,
               md5(string_agg("ordinal"::text || ':' || "values"::text, E'\\n' ORDER BY "ordinal")) AS md5
        FROM "NorthDatasetRow" WHERE "batchId" = ${batch.id}`;
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "NORTH_DATASET_REVISION_ACTIVATED", metadata: { path: ["importId"], equals: jobId } } });
      return { seconds, rowCount: batch.rowCount, parserVersion: batch.parserVersion, rows: Number(digest!.rows), first: digest!.first, last: digest!.last, md5: digest!.md5, skipped: (audit.metadata as { skippedDuplicates: number }).skippedDuplicates };
    };
    // Reference: validate-first creates the fields; the single pass maps onto the same field IDs, so values compare byte for byte.
    const created = sheet.columns.map((column) => ({ sourceOrdinal: column.ordinal, action: "CREATE", key: `c${column.ordinal}`, displayName: { en: column.header || `C${column.ordinal}` }, canonicalType: column.inferredType === "EMPTY" ? "TEXT" : column.inferredType, nullable: true }));
    const legacyJob = await makeJob(created);
    const legacy = await run(legacyJob.id, true);
    const fields = await prisma.northDatasetField.findMany({ where: { datasetId: dataset.id } });
    const byKey = new Map(fields.map((field) => [field.key, field.id]));
    const mapped = sheet.columns.map((column) => ({ sourceOrdinal: column.ordinal, action: "MAP", fieldId: byKey.get(`c${column.ordinal}`)! }));
    const singleJob = await makeJob(mapped);
    const single = await run(singleJob.id, false);
    // T-006: COPY by blocks into an unpublished batch must persist exactly the same as createMany in one transaction.
    const copied = await run((await makeJob(mapped)).id, false, "copy");
    console.log(`# ${label} ${duplicates}: ${single.rows} rows, validate-first ${legacy.seconds.toFixed(1)}s → single pass ${single.seconds.toFixed(1)}s → COPY ${copied.seconds.toFixed(1)}s, md5 ${single.md5}`);
    const { seconds: _a, ...legacyResult } = legacy;
    const { seconds: _b, ...singleResult } = single;
    const { seconds: _c, ...copiedResult } = copied;
    assert.deepEqual(singleResult, legacyResult);
    assert.deepEqual(copiedResult, legacyResult);
    assert.equal(single.rowCount, single.rows);
    assert.deepEqual([single.first, single.last], [0, single.rows - 1]);
  };

  const generated = await writeXlsx(scratch, "generated.xlsx", baseParts({ sheetXml: generatedSheet(20_000) }));
  await compare("generated", generated, "KEEP");
  await compare("generated", generated, "SKIP_EXACT");
  const real = process.env.EQUIVALENCE_XLSX;
  if (real && existsSync(real)) for (const duplicates of ["KEEP", "SKIP_EXACT"] as const) await compare("real", real, duplicates);
});
