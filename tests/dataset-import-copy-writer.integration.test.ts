import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { DatasetImportMaterializer, MaterializedRow } from "../src/modules/north/data/import-materialization-parser.js";

// T-006 acceptance (ADR-DE2-001 §6): lease fencing, resume, atomic publish, invisibility, cancellation and clean-up of the
// COPY writer. Needs an isolated, migrated PostgreSQL (TEST_DATABASE_URL=..._test).
test("COPY writer keeps unpublished rows fenced, resumable, invisible and removable", { skip: !process.env.TEST_DATABASE_URL, timeout: 180_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { prisma } = await import("../src/lib/database.js");
  const { NorthDatasetImportMaterializationWorker } = await import("../src/modules/north/data/import-materialization-worker.js");
  const { COPY_BLOCK_ROWS } = await import("../src/modules/north/data/import-copy-writer.js");
  t.after(() => prisma.$disconnect());

  const prefix = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { email: `${prefix}-copy@blackpolar.test`, emailVerified: true } });
  const organization = await prisma.organization.create({ data: { name: `Copy ${prefix}`, slug: `copy-${prefix}` } });
  const membership = await prisma.membership.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });

  const rowCount = COPY_BLOCK_ROWS * 2 + 345;
  const text = (n: number) => `fila ${n} \\ "q" \t\n\r ñ 漢 \\N \\. ${n % 7}`;
  /** Emits `rowCount` deterministic rows in batches of 500; `at` runs before the batch that starts at that row. */
  const materializer = (at: Record<number, () => Promise<unknown>> = {}): DatasetImportMaterializer => ({
    async materialize(input, sink) {
      const key = input.columns[0]!.fieldId;
      for (let start = 0; start < rowCount; start += 500) {
        await at[start]?.();
        const rows: MaterializedRow[] = [];
        for (let n = start; n < Math.min(start + 500, rowCount); n += 1) rows.push({ [key]: n % 11 ? text(n) : null });
        await sink.rows(rows);
      }
      return { parserVersion: "fake-1", rowCount, skippedDuplicates: 0 };
    },
  });
  const worker = (source: DatasetImportMaterializer, writer: "legacy" | "copy" = "copy") =>
    new NorthDatasetImportMaterializationWorker(`copy-${randomUUID().slice(0, 4)}`, source, { leaseMilliseconds: 60_000, heartbeatMilliseconds: 30_000, retryDelayMilliseconds: 0, writer });
  const newDataset = (slug: string) => prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: slug }, slug, createdBy: user.id } });
  const newJob = async (datasetId: string, column: Record<string, unknown> = { action: "CREATE", key: "name", displayName: { en: "Name" }, canonicalType: "TEXT" }) => {
    const job = await prisma.northDatasetImportJob.create({ data: {
      organizationId: organization.id, datasetId, requestedBy: user.id, requestedMembershipId: membership.id, idempotencyOperation: "DATASET_IMPORT_PREPARE", idempotencyKey: randomUUID(),
      requestHash: createHash("sha256").update(randomUUID()).digest("hex"), filename: "x.xlsx", declaredMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", declaredSize: 1n,
      declaredChecksum: "a".repeat(64), storageKey: `opaque/${prefix}/${randomUUID()}`, storageVersionId: "v1", status: "READY_TO_ACTIVATE", scanStatus: "APPROVED", confirmedAt: new Date(),
    } });
    const mapping = await prisma.northDatasetImportMappingVersion.create({ data: { organizationId: organization.id, datasetId, importId: job.id, version: 1, sheetOrdinal: 0, headerRow: 1, definition: { columns: [{ sourceOrdinal: 0, ...column }], duplicates: "KEEP" } as never, createdBy: user.id } });
    await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { activationMappingId: mapping.id, activationRequestedBy: user.id } });
    return job;
  };
  const batchOf = (importId: string) => prisma.northDatasetImportBatch.findUnique({ where: { importId } });
  // Field IDs differ between datasets, so the digest covers the only value of each row.
  const digest = async (importId: string) => (await prisma.$queryRaw<Array<{ rows: number; md5: string }>>`
    SELECT COUNT(*)::int AS rows, md5(string_agg("ordinal"::text || ':' || (SELECT string_agg(COALESCE(v.value, '<null>'), ',') FROM jsonb_each_text("values") v), E'\\n' ORDER BY "ordinal")) AS md5
    FROM "NorthDatasetRow" WHERE "batchId" = (SELECT "id" FROM "NorthDatasetImportBatch" WHERE "importId" = ${importId})`)[0]!;
  const activeRevision = async (id: string) => (await prisma.northDataset.findUniqueOrThrow({ where: { id } })).activeRevisionId;

  const referenceDataset = await newDataset("reference");
  const referenceJob = await newJob(referenceDataset.id);
  assert.equal(await worker(materializer(), "legacy").runOnce(), "SUCCEEDED");
  const expected = await digest(referenceJob.id);
  assert.equal(expected.rows, rowCount);

  await t.test("a connection killed while writing resumes at the checkpoint with no duplicates", async () => {
    const dataset = await newDataset("resume");
    const job = await newJob(dataset.id);
    const kill = async () => {
      while ((await batchOf(job.id))!.rowCount < COPY_BLOCK_ROWS) await new Promise((resolve) => setTimeout(resolve, 10));
      await prisma.$executeRaw`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND query NOT LIKE '%pg_terminate%' AND (query = 'COMMIT' OR query LIKE 'COPY "NorthDatasetRow"%')`;
    };
    assert.equal(await worker(materializer({ [COPY_BLOCK_ROWS + 500]: kill })).runOnce(), "READY_TO_ACTIVATE");
    const staged = (await batchOf(job.id))!;
    assert.deepEqual([staged.state, staged.schemaVersionId, staged.rowCount, (await digest(job.id)).rows], ["STAGING", null, COPY_BLOCK_ROWS, COPY_BLOCK_ROWS]);
    assert.equal(await activeRevision(dataset.id), null);
    assert.equal(await prisma.northDatasetField.count({ where: { datasetId: dataset.id } }), 0, "fields appear only when the data is published");
    await assert.rejects(prisma.$executeRaw`UPDATE "NorthDatasetRow" SET "ordinal" = "ordinal" + 1000000 WHERE "batchId" = ${staged.id}`, /append-only/);

    // Even with the flag back to legacy, staged rows are finished by the writer that started them.
    assert.equal(await worker(materializer(), "legacy").runOnce(), "SUCCEEDED");
    const published = (await batchOf(job.id))!;
    assert.deepEqual([published.id, published.state, published.rowCount, published.parserVersion], [staged.id, "PUBLISHED", rowCount, "fake-1"]);
    assert.deepEqual(await digest(job.id), expected);
    const samples = (await prisma.northDatasetImportJob.findUniqueOrThrow({ where: { id: job.id } })).stageMetrics as Array<{ resumedAtRow?: number }>;
    assert.equal(samples.at(-1)!.resumedAtRow, COPY_BLOCK_ROWS);
    await assert.rejects(prisma.$executeRaw`DELETE FROM "NorthDatasetRow" WHERE "batchId" = ${published.id}`, /append-only/);
    await assert.rejects(prisma.$executeRaw`UPDATE "NorthDatasetImportBatch" SET "state" = 'ABANDONED' WHERE "id" = ${published.id}`, /append-only/);
    await assert.rejects(prisma.$executeRaw`DELETE FROM "NorthDatasetImportBatch" WHERE "id" = ${published.id}`, /append-only/);
  });

  await t.test("a worker that lost its lease cannot write or publish after another one takes over", async () => {
    const dataset = await newDataset("fencing");
    const job = await newJob(dataset.id);
    const takeOver = async () => {
      await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { claimedAt: new Date(Date.now() - 2_000), claimExpiresAt: new Date(Date.now() - 1_000) } });
      assert.equal(await worker(materializer()).runOnce(), "SUCCEEDED");
    };
    assert.equal(await worker(materializer({ [COPY_BLOCK_ROWS + 500]: takeOver })).runOnce(), "LEASE_LOST");
    assert.deepEqual(await digest(job.id), expected);
    assert.equal(await prisma.northDatasetRevision.count({ where: { datasetId: dataset.id } }), 1);
  });

  await t.test("a lease that expired with nobody else around still blocks the write", async () => {
    const dataset = await newDataset("expired");
    const job = await newJob(dataset.id);
    let written = -1;
    const expire = async () => {
      while ((await batchOf(job.id))!.rowCount < COPY_BLOCK_ROWS) await new Promise((resolve) => setTimeout(resolve, 10));
      written = (await batchOf(job.id))!.rowCount;
      await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { claimedAt: new Date(Date.now() - 2_000), claimExpiresAt: new Date(Date.now() - 1_000) } });
    };
    assert.equal(await worker(materializer({ [COPY_BLOCK_ROWS + 500]: expire })).runOnce(), "LEASE_LOST");
    assert.equal((await batchOf(job.id))!.rowCount, written);
    assert.equal((await digest(job.id)).rows, written);
    assert.equal(await worker(materializer()).runOnce(), "SUCCEEDED");
    assert.deepEqual(await digest(job.id), expected);
  });

  await t.test("a failure while publishing leaves the previous revision active and the staged rows reusable", async () => {
    const dataset = await newDataset("publish");
    await newJob(dataset.id);
    assert.equal(await worker(materializer()).runOnce(), "SUCCEEDED");
    const before = await activeRevision(dataset.id);
    const job = await newJob(dataset.id, { action: "CREATE", key: "other", displayName: { en: "Other" }, canonicalType: "TEXT" });
    const collide = () => prisma.northDatasetField.create({ data: { id: `${prefix}-collision`, organizationId: organization.id, datasetId: dataset.id, key: "other", displayName: { en: "Other" }, canonicalType: "TEXT", nullable: true } });
    assert.equal(await worker(materializer({ 500: collide })).runOnce(), "READY_TO_ACTIVATE");
    const staged = (await batchOf(job.id))!;
    assert.deepEqual([staged.state, staged.rowCount], ["STAGING", rowCount]);
    assert.equal(await activeRevision(dataset.id), before);
    await assert.rejects(prisma.northDatasetRevisionBatch.create({ data: { organizationId: organization.id, datasetId: dataset.id, revisionId: before!, batchId: staged.id, ordinal: 9 } }), /published batches/);

    await prisma.northDatasetField.delete({ where: { id: `${prefix}-collision` } });
    assert.equal(await worker(materializer()).runOnce(), "SUCCEEDED");
    assert.deepEqual(await digest(job.id), expected);
    assert.notEqual(await activeRevision(dataset.id), before);
  });

  await t.test("rows staged by another parser or mapping are discarded and written again", async () => {
    const dataset = await newDataset("plan");
    const job = await newJob(dataset.id);
    assert.equal(await worker(materializer({ [COPY_BLOCK_ROWS + 500]: () => Promise.reject(new Error("stopped")) })).runOnce(), "READY_TO_ACTIVATE");
    await prisma.$executeRaw`UPDATE "NorthDatasetImportBatch" SET "planHash" = 'older parser' WHERE "importId" = ${job.id}`;
    assert.equal(await worker(materializer()).runOnce(), "SUCCEEDED");
    assert.deepEqual(await digest(job.id), expected);
  });

  await t.test("a cancelled import publishes nothing and its rows are swept by blocks", async () => {
    const dataset = await newDataset("cancel");
    const job = await newJob(dataset.id);
    const cancel = async () => {
      while ((await batchOf(job.id))!.rowCount < COPY_BLOCK_ROWS) await new Promise((resolve) => setTimeout(resolve, 10));
      await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { status: "CANCEL_REQUESTED", cancellationRequestedAt: new Date() } });
    };
    assert.equal(await worker(materializer({ [COPY_BLOCK_ROWS + 500]: cancel })).runOnce(), "CANCELLED");
    assert.equal(await activeRevision(dataset.id), null);
    assert.equal((await digest(job.id)).rows, COPY_BLOCK_ROWS);
    const published = await prisma.northDatasetRow.count({ where: { batch: { state: "PUBLISHED" } } });
    const idle = worker(materializer());
    for (let i = 0; i < 4 && await batchOf(job.id); i += 1) assert.equal(await idle.runOnce(), "IDLE");
    assert.equal(await batchOf(job.id), null);
    assert.equal(await prisma.northDatasetRow.count({ where: { datasetId: dataset.id } }), 0);
    assert.equal(await prisma.northDatasetRow.count({ where: { batch: { state: "PUBLISHED" } } }), published, "published rows are never swept");
  });
});
