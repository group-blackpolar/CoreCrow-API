import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { DatasetImportMaterializer, MaterializedRow } from "../src/modules/north/data/import-materialization-parser.js";

// A heartbeat renewal sent while the publish transaction is committing waits on the job row and then finds the job SUCCEEDED.
// Before the fix the worker reported LEASE_LOST for an import it had just published (seen in production: CTR, 74 s commit).
// A deferred constraint trigger that sleeps at COMMIT, scoped to one import, makes the slow commit deterministic.
test("a renewal that lands during a slow commit does not turn a published import into LEASE_LOST", { skip: !process.env.TEST_DATABASE_URL, timeout: 60_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { prisma } = await import("../src/lib/database.js");
  const { PrismaClient } = await import("@prisma/client");
  // The trigger is DDL: TEST_OWNER_DATABASE_URL in CI (where tests run as corecrow_app), otherwise the test URL itself.
  const ownerUrl = new URL(process.env.TEST_OWNER_DATABASE_URL || process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(ownerUrl.hostname) && ownerUrl.pathname.endsWith("_test"), "Owner statements require the dedicated local *_test database");
  const owner = new PrismaClient({ datasourceUrl: ownerUrl.toString(), log: [] });
  const { NorthDatasetImportMaterializationWorker } = await import("../src/modules/north/data/import-materialization-worker.js");
  t.after(() => Promise.all([prisma.$disconnect(), owner.$disconnect()]));

  const prefix = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { email: `${prefix}-slow@blackpolar.test`, emailVerified: true } });
  const organization = await prisma.organization.create({ data: { name: `Slow ${prefix}`, slug: `slow-${prefix}` } });
  const membership = await prisma.membership.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });
  const materializer: DatasetImportMaterializer = {
    async materialize(input, sink) {
      const rows: MaterializedRow[] = Array.from({ length: 300 }, (_, n) => ({ [input.columns[0]!.fieldId]: `fila ${n}` }));
      await sink.rows(rows);
      return { parserVersion: "fake-1", rowCount: rows.length, skippedDuplicates: 0 };
    },
  };
  await owner.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_slow_commit_${prefix}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); RETURN NULL; END $$`);
  t.after(() => owner.$executeRawUnsafe(`DROP FUNCTION IF EXISTS test_slow_commit_${prefix}() CASCADE`));

  for (const writer of ["legacy", "copy"] as const) {
    await t.test(writer, async () => {
      const dataset = await prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: writer }, slug: `${writer}-${prefix}`, createdBy: user.id } });
      const job = await prisma.northDatasetImportJob.create({ data: {
        organizationId: organization.id, datasetId: dataset.id, requestedBy: user.id, requestedMembershipId: membership.id, idempotencyOperation: "DATASET_IMPORT_PREPARE", idempotencyKey: randomUUID(),
        requestHash: createHash("sha256").update(randomUUID()).digest("hex"), filename: "x.xlsx", declaredMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", declaredSize: 1n,
        declaredChecksum: "a".repeat(64), storageKey: `opaque/${prefix}/${randomUUID()}`, storageVersionId: "v1", status: "READY_TO_ACTIVATE", scanStatus: "APPROVED", confirmedAt: new Date(),
      } });
      const mapping = await prisma.northDatasetImportMappingVersion.create({ data: { organizationId: organization.id, datasetId: dataset.id, importId: job.id, version: 1, sheetOrdinal: 0, headerRow: 1, definition: { columns: [{ sourceOrdinal: 0, action: "CREATE", key: "name", displayName: { en: "Name" }, canonicalType: "TEXT" }], duplicates: "KEEP" } as never, createdBy: user.id } });
      await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { activationMappingId: mapping.id, activationRequestedBy: user.id } });
      // Fires when the job becomes SUCCEEDED, i.e. inside the publish transaction, and sleeps at its COMMIT with the job row locked.
      await owner.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER test_slow_commit_${prefix}_${writer} AFTER UPDATE ON "NorthDatasetImportJob" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.id = '${job.id}' AND NEW.status = 'SUCCEEDED') EXECUTE FUNCTION test_slow_commit_${prefix}()`);

      const worker = new NorthDatasetImportMaterializationWorker(`slow-${writer}`, materializer, { leaseMilliseconds: 60_000, heartbeatMilliseconds: 100, retryDelayMilliseconds: 0, writer });
      // The renewal blocked behind the commit and the commit itself finish at about the same moment. Production saw the failed
      // renewal land first; holding the work's return for a moment after its commit makes that order deterministic here.
      const methods = worker as unknown as Record<"activate" | "activateStaged", (...args: unknown[]) => Promise<boolean>>;
      for (const name of ["activate", "activateStaged"] as const) {
        const original = methods[name].bind(worker);
        methods[name] = async (...args) => { const result = await original(...args); await new Promise((resolve) => setTimeout(resolve, 500)); return result; };
      }
      assert.equal(await worker.runOnce(), "SUCCEEDED");
      const stored = await prisma.northDatasetImportJob.findUniqueOrThrow({ where: { id: job.id } });
      assert.equal(stored.status, "SUCCEEDED");
      assert.equal((stored.stageMetrics as Array<{ outcome: string }>).at(-1)!.outcome, "SUCCEEDED");
      assert.ok((await prisma.northDataset.findUniqueOrThrow({ where: { id: dataset.id } })).activeRevisionId);
    });
  }
});
