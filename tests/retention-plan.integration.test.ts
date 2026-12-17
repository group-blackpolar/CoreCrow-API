import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

// D-C1 retention dry run: REPLACE history frees old batches, APPEND history keeps shared batches, nothing is written.
test("retention dry run keeps the active and previous revisions and protects batches shared through APPEND", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { prisma } = await import("../src/lib/database.js");
  const { planDatasetRetention, retentionPolicyFrom, ruleFor } = await import("../src/modules/north/data/retention-plan.js");
  t.after(() => prisma.$disconnect());

  assert.throws(() => retentionPolicyFrom('{"default":{"keepPrevious":0}}'), /between 1 and 100/, "the previous revision is always kept");
  const policy = retentionPolicyFrom(JSON.stringify({ default: { keepPrevious: 1 }, organizations: { orgX: { keepPrevious: 2, datasets: { dsY: { keepPrevious: 3 } } } } }));
  assert.deepEqual([ruleFor(policy, "other", "d"), ruleFor(policy, "orgX", "d"), ruleFor(policy, "orgX", "dsY")].map((rule) => rule.keepPrevious), [1, 2, 3]);

  const prefix = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { email: `${prefix}-retention@blackpolar.test`, emailVerified: true } });
  const organization = await prisma.organization.create({ data: { name: `Retention ${prefix}`, slug: `retention-${prefix}` } });
  const membership = await prisma.membership.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });

  // Builds revisions exactly as materialization does: each import adds one batch; APPEND lists every earlier batch too.
  const history = async (slug: string, modes: Array<"REPLACE_DATASET" | "APPEND">) => {
    const dataset = await prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: slug }, slug, createdBy: user.id } });
    const schema = await prisma.northDatasetSchemaVersion.create({ data: { organizationId: organization.id, datasetId: dataset.id, version: 1, createdBy: user.id } });
    let previous: string[] = [];
    let revisionId = "";
    for (const [index, mode] of modes.entries()) {
      const job = await prisma.northDatasetImportJob.create({ data: {
        organizationId: organization.id, datasetId: dataset.id, requestedBy: user.id, requestedMembershipId: membership.id,
        idempotencyOperation: "DATASET_IMPORT_PREPARE", idempotencyKey: randomUUID(), requestHash: "a".repeat(64), filename: "x.xlsx",
        declaredMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", declaredSize: 1n, declaredChecksum: "a".repeat(64),
        storageKey: `opaque/${prefix}/${randomUUID()}`, storageVersionId: "v1", status: "READY_TO_ACTIVATE", scanStatus: "APPROVED", confirmedAt: new Date(),
      } });
      const mapping = await prisma.northDatasetImportMappingVersion.create({ data: { organizationId: organization.id, datasetId: dataset.id, importId: job.id, version: 1, sheetOrdinal: 0, headerRow: 1, definition: { columns: [] }, createdBy: user.id } });
      const batch = await prisma.northDatasetImportBatch.create({ data: { id: randomUUID(), organizationId: organization.id, datasetId: dataset.id, importId: job.id, schemaVersionId: schema.id, mappingVersionId: mapping.id, sheetOrdinal: 0, rowCount: 100 * (index + 1), parserVersion: "test" } });
      revisionId = randomUUID();
      const batches = mode === "APPEND" ? [...previous, batch.id] : [batch.id];
      await prisma.northDatasetRevision.create({ data: { id: revisionId, organizationId: organization.id, datasetId: dataset.id, schemaVersionId: schema.id, version: index + 1, mode, rowCount: 0, createdBy: user.id } });
      await prisma.northDatasetRevisionBatch.createMany({ data: batches.map((batchId, ordinal) => ({ organizationId: organization.id, datasetId: dataset.id, revisionId, batchId, ordinal })) });
      previous = batches;
    }
    await prisma.northDataset.update({ where: { id: dataset.id }, data: { activeRevisionId: revisionId, currentSchemaVersionId: schema.id } });
    return dataset.id;
  };
  const replaced = await history("replaced", ["REPLACE_DATASET", "REPLACE_DATASET", "REPLACE_DATASET", "REPLACE_DATASET"]);
  const appended = await history("appended", ["REPLACE_DATASET", "APPEND", "APPEND"]);
  const mixed = await history("mixed", ["REPLACE_DATASET", "APPEND", "REPLACE_DATASET"]);

  const counts = async () => Promise.all([prisma.northDatasetImportBatch.count(), prisma.northDatasetRevision.count(), prisma.northDatasetRevisionBatch.count()]);
  const before = await counts();
  const { plans } = await prisma.$transaction(async (tx) => { await tx.$executeRaw`SET TRANSACTION READ ONLY`; return planDatasetRetention(tx, retentionPolicyFrom(undefined), { datasetIds: [replaced, appended, mixed] }); });
  assert.deepEqual(await counts(), before, "a dry run writes nothing");
  const plan = (id: string) => plans.find((item) => item.datasetId === id)!;

  // REPLACE v1..v4, active v4: keeps v4 + v3; batches of v1 and v2 are candidates; those versions are gone.
  assert.deepEqual(plan(replaced).keptVersions, [4, 3]);
  assert.deepEqual(plan(replaced).candidates.map((candidate) => [candidate.rows, candidate.revisionsLost, candidate.shared]).sort(), [[100, [1], false], [200, [2], false]]);
  assert.deepEqual(plan(replaced).revisionsRemoved, [1, 2]);
  assert.equal(plan(replaced).candidateRows, 300);

  // APPEND v1 → v2 (b1,b2) → v3 (b1,b2,b3): v1 is dropped but its only batch is still listed by kept v2/v3: nothing is freed.
  assert.deepEqual(plan(appended).keptVersions, [3, 2]);
  assert.equal(plan(appended).candidates.length, 0, "a batch listed by a kept APPEND revision is never a candidate");
  assert.deepEqual(plan(appended).revisionsPartiallyKept, [1]);

  // v1 (b1) → APPEND v2 (b1,b2) → REPLACE v3 (b3), active v3, keeps v3 + v2: b1 and b2 stay (v2 lists them); v1 is dropped.
  assert.deepEqual(plan(mixed).keptVersions, [3, 2]);
  assert.equal(plan(mixed).candidates.length, 0);
  const strict = await prisma.$transaction(async (tx) => planDatasetRetention(tx, retentionPolicyFrom(JSON.stringify({ default: { keepPrevious: 1 }, organizations: { [organization.id]: { keepPrevious: 1, datasets: { [mixed]: { keepPrevious: 1 } } } } })), { datasetIds: [mixed] }));
  assert.equal(strict.plans[0]!.rule.keepPrevious, 1);
});
