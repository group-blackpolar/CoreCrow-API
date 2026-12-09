/**
 * The only place that decides a person's effective consent state (ADR 033). Every path (own view, accept, revoke, status, summary,
 * consents.require) feeds it the person's LATEST grant and the document's last material version, so they can never disagree.
 *
 *  - NONE      no grant yet.
 *  - REVOKED   the latest grant is revoked. An earlier grant is never reactivated: only a newer grant replaces the latest.
 *  - OUTDATED  the latest grant is not revoked but predates the last material version. A later non-material version never
 *              validates it again, because the threshold is the highest material version, not the current one.
 *  - ACTIVE    the latest grant is not revoked and its version is at or after the last material version.
 */
export const consentStatuses = ["NONE", "ACTIVE", "OUTDATED", "REVOKED"] as const;
export type ConsentStatus = (typeof consentStatuses)[number];

export type LatestGrant = { grantId: string; versionId: string; version: number; grantedAt: Date; revokedAt: Date | null };

export function effectiveStatus(latest: LatestGrant | null | undefined, lastMaterialVersion: number): ConsentStatus {
  if (!latest) return "NONE";
  if (latest.revokedAt) return "REVOKED";
  return latest.version >= lastMaterialVersion ? "ACTIVE" : "OUTDATED";
}

/** Smallest group size that may be published in an aggregate. The server owns it: no request parameter can lower it. */
export const MINIMUM_GROUP_SIZE = 5;

/**
 * Aggregate counts with small-cell suppression. A suppressed cell is `null` (a real zero stays 0).
 *  1. cohort smaller than the minimum: every cell is suppressed (so a tiny pilot publishes nothing);
 *  2. a cell with 1..minimum-1 people is suppressed;
 *  3. if exactly one cell was suppressed, the smallest remaining non-zero cell is suppressed too, so the hidden value cannot be
 *     recovered by subtracting from a population the reader already knows (complementary suppression).
 * Limits (documented in ADR 033): repeated queries over time, differences between documents and outside knowledge can still narrow a value;
 * this reduces re-identification risk, it does not make the data anonymous.
 */
export function suppressCounts(counts: Record<ConsentStatus, number>, minimum = MINIMUM_GROUP_SIZE): Record<ConsentStatus, number | null> {
  const keys = consentStatuses;
  const total = keys.reduce((sum, key) => sum + counts[key], 0);
  const out = { ...counts } as Record<ConsentStatus, number | null>;
  if (total < minimum) {
    for (const key of keys) out[key] = null;
    return out;
  }
  const hidden = keys.filter((key) => counts[key] > 0 && counts[key] < minimum);
  for (const key of hidden) out[key] = null;
  if (hidden.length === 1) {
    const next = keys.filter((key) => out[key] !== null && counts[key] > 0).sort((a, b) => counts[a] - counts[b])[0];
    if (next) out[next] = null;
  }
  return out;
}
