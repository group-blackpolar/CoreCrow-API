import { Prisma } from "../../../lib/database.js";
import type { Transaction } from "../../../shared/transaction.js";

/**
 * Data Engine V2 · D-C1 · retention DRY RUN. Reads only: it never deletes, archives or changes anything.
 *
 * For each dataset it decides which revisions a policy keeps (always the active one, at least `keepPrevious` ≥ 1 older
 * ones, and any revision newer than the active one), then which import batches are still referenced by a kept revision.
 * A batch referenced by ANY kept revision is protected, which is what keeps APPEND history safe: an APPEND revision lists
 * every earlier batch, so those batches stay as long as one kept revision lists them. Everything else is a candidate,
 * reported with its rows, an estimate of the space it holds, the revisions that would no longer be restorable once it is
 * gone, and whether it is shared with other revisions.
 */
export type RetentionRule = { keepPrevious: number };
export type RetentionPolicy = {
  default: RetentionRule;
  organizations?: Record<string, RetentionRule & { datasets?: Record<string, RetentionRule> }>;
};

export const MINIMUM_PREVIOUS_REVISIONS = 1;

/** Parses NORTH_RETENTION_POLICY (JSON). Rules below the minimum are refused, never silently raised. */
export function retentionPolicyFrom(raw: string | undefined): RetentionPolicy {
  const policy = raw?.trim() ? JSON.parse(raw) as RetentionPolicy : { default: { keepPrevious: MINIMUM_PREVIOUS_REVISIONS } };
  const check = (rule: RetentionRule | undefined, where: string) => {
    if (!rule || !Number.isSafeInteger(rule.keepPrevious) || rule.keepPrevious < MINIMUM_PREVIOUS_REVISIONS || rule.keepPrevious > 100)
      throw new Error(`Retention policy ${where}.keepPrevious must be an integer between ${MINIMUM_PREVIOUS_REVISIONS} and 100`);
  };
  check(policy.default, "default");
  for (const [organizationId, organization] of Object.entries(policy.organizations ?? {})) {
    check(organization, `organizations.${organizationId}`);
    for (const [datasetId, dataset] of Object.entries(organization.datasets ?? {})) check(dataset, `organizations.${organizationId}.datasets.${datasetId}`);
  }
  return policy;
}

export function ruleFor(policy: RetentionPolicy, organizationId: string, datasetId: string): RetentionRule {
  const organization = policy.organizations?.[organizationId];
  return organization?.datasets?.[datasetId] ?? (organization ? { keepPrevious: organization.keepPrevious } : policy.default);
}

export type RetentionCandidate = {
  batchId: string;
  createdAt: Date;
  rows: number;
  estimatedBytes: number;
  /** Revisions that list this batch and are not kept: they could not be restored after a purge (unless archived first). */
  revisionsLost: number[];
  /** Listed by more than one revision (APPEND history). */
  shared: boolean;
};

export type DatasetRetentionPlan = {
  organizationId: string;
  datasetId: string;
  rule: RetentionRule;
  activeVersion: number | null;
  revisions: number;
  keptVersions: number[];
  keptBatches: number;
  candidates: RetentionCandidate[];
  candidateRows: number;
  estimatedBytes: number;
  /** Not kept and every one of their batches is a candidate: these versions disappear entirely. */
  revisionsRemoved: number[];
  /** Not kept but some of their batches stay because a kept revision shares them: the version itself is still gone. */
  revisionsPartiallyKept: number[];
  notes: string[];
};

type RevisionRow = { organizationId: string; datasetId: string; id: string; version: number; active: boolean };
type LinkRow = { revisionId: string; batchId: string };
type BatchRow = { id: string; organizationId: string; datasetId: string; rowCount: number; createdAt: Date };

/**
 * Plans retention for every dataset that has revisions (or only `datasetIds`). `bytesPerRow` comes from a sample of the
 * table plus its indexes, so `estimatedBytes` is an estimate of what a purge followed by a VACUUM could give back.
 */
export async function planDatasetRetention(tx: Transaction, policy: RetentionPolicy, options: { datasetIds?: string[] } = {}): Promise<{ bytesPerRow: number; plans: DatasetRetentionPlan[] }> {
  const filter = options.datasetIds?.length ? Prisma.sql`AND r."datasetId" IN (${Prisma.join(options.datasetIds)})` : Prisma.empty;
  const revisions = await tx.$queryRaw<RevisionRow[]>`
    SELECT r."organizationId", r."datasetId", r."id", r."version", (d."activeRevisionId" = r."id") AS active
    FROM "NorthDatasetRevision" r JOIN "NorthDataset" d ON d."id" = r."datasetId" AND d."organizationId" = r."organizationId"
    WHERE TRUE ${filter}
    ORDER BY r."organizationId", r."datasetId", r."version" DESC`;
  const datasetIds = [...new Set(revisions.map((revision) => revision.datasetId))];
  if (!datasetIds.length) return { bytesPerRow: 0, plans: [] };
  const links = await tx.$queryRaw<LinkRow[]>`SELECT "revisionId", "batchId" FROM "NorthDatasetRevisionBatch" WHERE "datasetId" IN (${Prisma.join(datasetIds)})`;
  const batches = await tx.$queryRaw<BatchRow[]>`SELECT "id", "organizationId", "datasetId", "rowCount", "createdAt" FROM "NorthDatasetImportBatch" WHERE "state" = 'PUBLISHED' AND "datasetId" IN (${Prisma.join(datasetIds)})`;
  const [size] = await tx.$queryRaw<Array<{ bytes: bigint; rows: bigint }>>`
    SELECT pg_total_relation_size('"NorthDatasetRow"')::bigint AS bytes, GREATEST(c.reltuples, 0)::bigint AS rows
    FROM pg_class c WHERE c.oid = '"NorthDatasetRow"'::regclass`;
  const bytesPerRow = size && Number(size.rows) > 0 ? Number(size.bytes) / Number(size.rows) : 0;

  const byRevision = new Map<string, string[]>();
  const byBatch = new Map<string, string[]>();
  for (const link of links) {
    byRevision.set(link.revisionId, [...(byRevision.get(link.revisionId) ?? []), link.batchId]);
    byBatch.set(link.batchId, [...(byBatch.get(link.batchId) ?? []), link.revisionId]);
  }
  const plans: DatasetRetentionPlan[] = [];
  for (const datasetId of datasetIds) {
    const own = revisions.filter((revision) => revision.datasetId === datasetId);
    const organizationId = own[0]!.organizationId;
    const rule = ruleFor(policy, organizationId, datasetId);
    const notes: string[] = [];
    const activeIndex = own.findIndex((revision) => revision.active);
    // Newest first. With no active revision nothing is dropped: there is no reference point to count back from.
    const kept = new Set(activeIndex < 0 ? own.map((revision) => revision.id) : own.slice(0, activeIndex + 1 + rule.keepPrevious).map((revision) => revision.id));
    if (activeIndex < 0) notes.push("No active revision: everything is kept.");
    if (activeIndex > 0) notes.push(`${activeIndex} revision(s) newer than the active one are kept.`);
    const keptBatches = new Set(own.filter((revision) => kept.has(revision.id)).flatMap((revision) => byRevision.get(revision.id) ?? []));
    const versionOf = new Map(own.map((revision) => [revision.id, revision.version]));
    const candidates = batches.filter((batch) => batch.datasetId === datasetId && !keptBatches.has(batch.id)).map((batch) => {
      const listedBy = byBatch.get(batch.id) ?? [];
      return {
        batchId: batch.id, createdAt: batch.createdAt, rows: batch.rowCount, estimatedBytes: Math.round(batch.rowCount * bytesPerRow),
        revisionsLost: listedBy.map((id) => versionOf.get(id)!).sort((a, b) => a - b), shared: listedBy.length > 1,
      } satisfies RetentionCandidate;
    });
    const candidateIds = new Set(candidates.map((candidate) => candidate.batchId));
    const dropped = own.filter((revision) => !kept.has(revision.id));
    const revisionsRemoved = dropped.filter((revision) => (byRevision.get(revision.id) ?? []).every((id) => candidateIds.has(id))).map((revision) => revision.version);
    const revisionsPartiallyKept = dropped.filter((revision) => !revisionsRemoved.includes(revision.version)).map((revision) => revision.version);
    if (candidates.some((candidate) => !candidate.revisionsLost.length)) notes.push("Some candidate batches are listed by no revision at all.");
    if (revisionsPartiallyKept.length) notes.push("Some dropped versions share batches with kept APPEND revisions: those batches stay, the versions cannot be restored.");
    plans.push({
      organizationId, datasetId, rule, activeVersion: activeIndex < 0 ? null : own[activeIndex]!.version, revisions: own.length,
      keptVersions: own.filter((revision) => kept.has(revision.id)).map((revision) => revision.version), keptBatches: keptBatches.size,
      candidates, candidateRows: candidates.reduce((sum, candidate) => sum + candidate.rows, 0),
      estimatedBytes: candidates.reduce((sum, candidate) => sum + candidate.estimatedBytes, 0),
      revisionsRemoved: revisionsRemoved.sort((a, b) => a - b), revisionsPartiallyKept: revisionsPartiallyKept.sort((a, b) => a - b), notes,
    });
  }
  return { bytesPerRow, plans };
}
