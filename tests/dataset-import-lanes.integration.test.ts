import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";

// T-032: claim fairness across organizations. Needs an isolated, migrated PostgreSQL database (TEST_DATABASE_URL=..._test).
test("a tenant with a leased job yields the next claim to a waiting tenant, but is never starved", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { prisma } = await import("../src/lib/database.js");
  const { preferIdleOrganizations } = await import("../src/modules/north/data/import-claim-fairness.js");
  t.after(() => prisma.$disconnect());

  const prefix = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { email: `${prefix}-lanes@blackpolar.test`, emailVerified: true } });
  const tenant = async (label: string) => {
    const organization = await prisma.organization.create({ data: { name: `Lanes ${label} ${prefix}`, slug: `lanes-${label}-${prefix}` } });
    const membership = await prisma.membership.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });
    const dataset = await prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: label }, slug: label, createdBy: user.id } });
    const job = (status: "ACTIVATING" | "READY_TO_ACTIVATE", leased: boolean) => prisma.northDatasetImportJob.create({
      data: {
        organizationId: organization.id, datasetId: dataset.id, requestedBy: user.id, requestedMembershipId: membership.id,
        idempotencyOperation: "DATASET_IMPORT_PREPARE", idempotencyKey: randomUUID(), requestHash: createHash("sha256").update(randomUUID()).digest("hex"), filename: "x.xlsx",
        declaredMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", declaredSize: 1n, declaredChecksum: "a".repeat(64),
        storageKey: `opaque/${prefix}/${randomUUID()}`, storageVersionId: "v1", status, scanStatus: "APPROVED", confirmedAt: new Date(),
        ...(leased ? { claimToken: randomUUID(), claimedBy: "other", claimedAt: new Date(), claimExpiresAt: new Date(Date.now() + 60_000) } : {}),
      },
    });
    return { organization, job };
  };
  const a = await tenant("a");
  const b = await tenant("b");
  await a.job("ACTIVATING", true);
  const aWaiting = await a.job("READY_TO_ACTIVATE", false);
  const bWaiting = await b.job("READY_TO_ACTIVATE", false);
  const now = new Date();

  const ordered = await prisma.$transaction((tx) => preferIdleOrganizations(tx, "ACTIVATING", now, [aWaiting, bWaiting]));
  assert.deepEqual(ordered.map((job) => job.id), [bWaiting.id, aWaiting.id], "the idle tenant goes first");
  const alone = await prisma.$transaction((tx) => preferIdleOrganizations(tx, "ACTIVATING", now, [aWaiting]));
  assert.deepEqual(alone.map((job) => job.id), [aWaiting.id], "a busy tenant still gets a free slot when nobody else waits");
  const expired = await prisma.$transaction((tx) => preferIdleOrganizations(tx, "ACTIVATING", new Date(Date.now() + 120_000), [aWaiting, bWaiting]));
  assert.deepEqual(expired.map((job) => job.id), [aWaiting.id, bWaiting.id], "an expired lease no longer counts as busy");
});
