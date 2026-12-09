import { Prisma } from "../../lib/database.js";
import type { Transaction } from "../../shared/transaction.js";
import type { LatestGrant } from "./state.js";

export type LatestGrantRow = LatestGrant & { documentId: string; userId: string };

export const consentRepository = {
  /**
   * Serializes everything one person does to one document (accept, revoke) and returns once earlier work on it has committed.
   * Write paths run in READ COMMITTED on purpose: every statement after the lock sees the committed result of whoever held it,
   * which avoids serialization failures and retry storms for a person who double-clicks (ADR 033).
   */
  lockPerson(tx: Transaction, organizationId: string, userId: string, documentId: string) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`consent:${organizationId}:${userId}:${documentId}`}, 0))`;
  },
  /** Row locks on the document: acceptors share it, publish/archive take it exclusively, so they never interleave. */
  async lockDocument(tx: Transaction, organizationId: string, documentId: string, mode: "share" | "update") {
    const rows = mode === "share"
      ? await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ConsentDocument" WHERE "id" = ${documentId} AND "organizationId" = ${organizationId} FOR SHARE`
      : await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ConsentDocument" WHERE "id" = ${documentId} AND "organizationId" = ${organizationId} FOR UPDATE`;
    return rows.length > 0;
  },
  document(tx: Transaction, organizationId: string, id: string) {
    return tx.consentDocument.findFirst({ where: { id, organizationId } });
  },
  documentByPurpose(tx: Transaction, organizationId: string, purpose: string) {
    return tx.consentDocument.findUnique({ where: { organizationId_purpose: { organizationId, purpose } } });
  },
  documents(tx: Transaction, organizationId: string, ids?: string[]) {
    return tx.consentDocument.findMany({ where: { organizationId, ...(ids ? { id: { in: ids } } : {}) }, orderBy: [{ purpose: "asc" }, { id: "asc" }] });
  },
  createDocument(tx: Transaction, data: { organizationId: string; purpose: string; draftTitle: string; draftBody: string; createdBy: string }) {
    return tx.consentDocument.create({ data });
  },
  /** Compare-and-set on the draft revision: 0 means somebody else saved first. */
  updateDraft(tx: Transaction, organizationId: string, id: string, expectedRevision: number, data: { draftTitle?: string; draftBody?: string }) {
    return tx.consentDocument.updateMany({ where: { id, organizationId, draftRevision: expectedRevision, status: "ACTIVE" }, data: { ...data, draftRevision: { increment: 1 } } });
  },
  archive(tx: Transaction, organizationId: string, id: string) {
    return tx.consentDocument.updateMany({ where: { id, organizationId, status: "ACTIVE" }, data: { status: "ARCHIVED" } });
  },
  setCurrentVersion(tx: Transaction, organizationId: string, id: string, versionId: string) {
    return tx.consentDocument.updateMany({ where: { id, organizationId }, data: { currentVersionId: versionId } });
  },
  version(tx: Transaction, organizationId: string, documentId: string, id: string) {
    return tx.consentVersion.findFirst({ where: { id, documentId, organizationId } });
  },
  versions(tx: Transaction, organizationId: string, documentId: string) {
    return tx.consentVersion.findMany({ where: { organizationId, documentId }, orderBy: { version: "desc" } });
  },
  versionsByIds(tx: Transaction, organizationId: string, ids: string[]) {
    return tx.consentVersion.findMany({ where: { organizationId, id: { in: ids } } });
  },
  async maxVersion(tx: Transaction, documentId: string) {
    return (await tx.consentVersion.aggregate({ where: { documentId }, _max: { version: true } }))._max.version ?? 0;
  },
  createVersion(tx: Transaction, data: { organizationId: string; documentId: string; version: number; title: string; body: string; contentHash: string; materialChange: boolean; materialReason: string; publishedBy: string }) {
    return tx.consentVersion.create({ data });
  },
  /** Highest material version per document: the threshold below which an acceptance is OUTDATED. */
  async lastMaterial(tx: Transaction, documentIds: string[]) {
    const rows = await tx.consentVersion.groupBy({ by: ["documentId"], where: { documentId: { in: documentIds }, materialChange: true }, _max: { version: true } });
    return new Map(rows.map((row) => [row.documentId, row._max.version ?? 0]));
  },
  /** The latest grant (highest seq) of each person and document, with its version number and revocation. */
  async latestGrants(tx: Transaction, organizationId: string, filter: { documentId?: string; userId?: string; userIds?: string[] }): Promise<LatestGrantRow[]> {
    const rows = await tx.$queryRaw<{ documentId: string; userId: string; grantId: string; versionId: string; version: number; grantedAt: Date; revokedAt: Date | null }[]>(Prisma.sql`
      SELECT DISTINCT ON (g."documentId", g."userId") g."documentId", g."userId", g."id" AS "grantId", g."versionId", v."version", g."grantedAt", r."revokedAt"
      FROM "ConsentGrant" g
      JOIN "ConsentVersion" v ON v."id" = g."versionId"
      LEFT JOIN "ConsentRevocation" r ON r."grantId" = g."id"
      WHERE g."organizationId" = ${organizationId}
        ${filter.documentId ? Prisma.sql`AND g."documentId" = ${filter.documentId}` : Prisma.empty}
        ${filter.userId ? Prisma.sql`AND g."userId" = ${filter.userId}` : Prisma.empty}
        ${filter.userIds ? Prisma.sql`AND g."userId" = ANY(${filter.userIds}::text[])` : Prisma.empty}
      ORDER BY g."documentId", g."userId", g."seq" DESC`);
    return rows.map((row) => ({ ...row, version: Number(row.version) }));
  },
  async nextSeq(tx: Transaction, organizationId: string, userId: string, documentId: string) {
    return ((await tx.consentGrant.aggregate({ where: { organizationId, userId, documentId }, _max: { seq: true } }))._max.seq ?? 0) + 1;
  },
  createGrant(tx: Transaction, data: { organizationId: string; documentId: string; versionId: string; userId: string; seq: number }) {
    return tx.consentGrant.create({ data });
  },
  grant(tx: Transaction, organizationId: string, id: string) {
    return tx.consentGrant.findFirst({ where: { id, organizationId } });
  },
  revocation(tx: Transaction, grantId: string) {
    return tx.consentRevocation.findUnique({ where: { grantId } });
  },
  createRevocation(tx: Transaction, organizationId: string, grantId: string) {
    return tx.consentRevocation.create({ data: { organizationId, grantId } });
  },
  /** A person's own grants, newest first with a deterministic tie-break, each with its revocation time if any. */
  async history(tx: Transaction, organizationId: string, userId: string, take: number, cursor?: string) {
    const rows = await tx.consentGrant.findMany({
      where: { organizationId, userId },
      orderBy: [{ grantedAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const revocations = await tx.consentRevocation.findMany({ where: { grantId: { in: rows.map((row) => row.id) } } });
    const revokedAt = new Map(revocations.map((row) => [row.grantId, row.revokedAt]));
    return rows.map((row) => ({ ...row, revokedAt: revokedAt.get(row.id) ?? null }));
  },
};
