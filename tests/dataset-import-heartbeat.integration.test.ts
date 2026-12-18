import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";

// A heartbeat renewal that waits on the job row while the activation commits, then finds the job finished, must not
// turn a committed, published import into LEASE_LOST. Renewing every millisecond makes one land in that window.
// Needs an isolated, migrated PostgreSQL (TEST_DATABASE_URL=..._test).
test("a renewal racing the commit does not mislabel a published import as LEASE_LOST", { skip: !process.env.TEST_DATABASE_URL, timeout: 300_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { prisma } = await import("../src/lib/database.js");
  const { NorthDatasetImportMaterializationWorker } = await import("../src/modules/north/data/import-materialization-worker.js");
  type Materializer = ConstructorParameters<typeof NorthDatasetImportMaterializationWorker>[1];
  t.after(() => prisma.$disconnect());

  const prefix = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { email: `${prefix}-heartbeat@blackpolar.test`, emailVerified: true } });
  const organization = await prisma.organization.create({ data: { name: `Heartbeat ${prefix}`, slug: `heartbeat-${prefix}` } });
  const membership = await prisma.membership.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });
  const early = new Date("2000-01-01T00:00:00Z");
  // Rows arrive over ~100 ms, so renewals are queued back to back when the activation publishes and commits.
  const materializer: Materializer = {
    async materialize(input, sink) {
      for (let block = 0; block < 10; block += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await sink.rows(Array.from({ length: 50 }, (_, index) => ({ [input.columns[0]!.fieldId]: `row ${block}-${index}` })));
      }
      return { parserVersion: "stub-1", rowCount: 500 };
    },
  };

  for (const writer of ["legacy", "copy"] as const) for (let attempt = 1; attempt <= 5; attempt += 1) {
    const dataset = await prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: "hb" }, slug: `hb-${writer}-${attempt}-${prefix}`, createdBy: user.id } });
    const job = await prisma.northDatasetImportJob.create({ data: {
      organizationId: organization.id, datasetId: dataset.id, requestedBy: user.id, requestedMembershipId: membership.id,
      idempotencyOperation: "DATASET_IMPORT_PREPARE", idempotencyKey: randomUUID(), requestHash: createHash("sha256").update(randomUUID()).digest("hex"), filename: "x.xlsx",
      declaredMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", declaredSize: 1n, declaredChecksum: "a".repeat(64),
      storageKey: `opaque/${prefix}/${randomUUID()}`, storageVersionId: "v1", status: "READY_TO_ACTIVATE", scanStatus: "APPROVED", confirmedAt: early, availableAt: early,
    } });
    const mapping = await prisma.northDatasetImportMappingVersion.create({ data: { organizationId: organization.id, datasetId: dataset.id, importId: job.id, version: 1, sheetOrdinal: 0, headerRow: 1, definition: { columns: [{ sourceOrdinal: 0, action: "CREATE", key: "c0", displayName: { en: "C0" }, canonicalType: "TEXT", nullable: true }] } as never, createdBy: user.id } });
    await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { activationMappingId: mapping.id, activationRequestedBy: user.id } });
    const worker = new NorthDatasetImportMaterializationWorker(`hb-${prefix}`, materializer, { leaseMilliseconds: 60_000, heartbeatMilliseconds: 1, retryDelayMilliseconds: 1_000, writer });
    const outcome = await worker.runOnce();
    const after = await prisma.northDatasetImportJob.findUniqueOrThrow({ where: { id: job.id } });
    assert.equal(after.status, "SUCCEEDED", `${writer} #${attempt}`);
    assert.equal(outcome, "SUCCEEDED", `${writer} #${attempt}: the job is ${after.status}`);
  }
});
