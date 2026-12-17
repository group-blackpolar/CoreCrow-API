import type { Prisma } from "../../../lib/database.js";

/**
 * Orders claim candidates so organizations with no job of their own currently leased in `status` come first (T-032).
 * Order is otherwise kept (oldest first), and a busy organization is still claimed when nobody else is waiting, so this
 * never starves anyone: it only stops one tenant's queue from taking every slot while another tenant waits.
 */
export async function preferIdleOrganizations<T extends { organizationId: string }>(
  tx: Prisma.TransactionClient,
  status: "ANALYZING" | "ACTIVATING",
  now: Date,
  candidates: T[],
): Promise<T[]> {
  if (candidates.length < 2) return candidates;
  const busy = new Set((await tx.northDatasetImportJob.findMany({
    where: { status, claimToken: { not: null }, claimExpiresAt: { gt: now }, organizationId: { in: [...new Set(candidates.map((candidate) => candidate.organizationId))] } },
    select: { organizationId: true },
    distinct: ["organizationId"],
  })).map((job) => job.organizationId));
  if (!busy.size) return candidates;
  return [...candidates.filter((candidate) => !busy.has(candidate.organizationId)), ...candidates.filter((candidate) => busy.has(candidate.organizationId))];
}
