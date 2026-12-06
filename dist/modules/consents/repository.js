import { Prisma } from "../../lib/database.js";
export const consentRepository = {
    /**
     * Serializes everything one person does to one document (accept, revoke) and returns once earlier work on it has committed.
     * Write paths run in READ COMMITTED on purpose: every statement after the lock sees the committed result of whoever held it,
     * which avoids serialization failures and retry storms for a person who double-clicks (ADR 033).
     */
    lockPerson(tx, organizationId, userId, documentId) {
        return tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtextextended(${`consent:${organizationId}:${userId}:${documentId}`}, 0))`;
    },
    /** Row locks on the document: acceptors share it, publish/archive take it exclusively, so they never interleave. */
    async lockDocument(tx, organizationId, documentId, mode) {
        const rows = mode === "share"
            ? await tx.$queryRaw `SELECT "id" FROM "ConsentDocument" WHERE "id" = ${documentId} AND "organizationId" = ${organizationId} FOR SHARE`
            : await tx.$queryRaw `SELECT "id" FROM "ConsentDocument" WHERE "id" = ${documentId} AND "organizationId" = ${organizationId} FOR UPDATE`;
        return rows.length > 0;
    },
    document(tx, organizationId, id) {
        return tx.consentDocument.findFirst({ where: { id, organizationId } });
    },
    documentByPurpose(tx, organizationId, purpose) {
        return tx.consentDocument.findUnique({ where: { organizationId_purpose: { organizationId, purpose } } });
    },
    documents(tx, organizationId, ids) {
        return tx.consentDocument.findMany({ where: { organizationId, ...(ids ? { id: { in: ids } } : {}) }, orderBy: [{ purpose: "asc" }, { id: "asc" }] });
    },
    createDocument(tx, data) {
        return tx.consentDocument.create({ data });
    },
    /** Compare-and-set on the draft revision: 0 means somebody else saved first. */
    updateDraft(tx, organizationId, id, expectedRevision, data) {
        return tx.consentDocument.updateMany({ where: { id, organizationId, draftRevision: expectedRevision, status: "ACTIVE" }, data: { ...data, draftRevision: { increment: 1 } } });
    },
    archive(tx, organizationId, id) {
        return tx.consentDocument.updateMany({ where: { id, organizationId, status: "ACTIVE" }, data: { status: "ARCHIVED" } });
    },
    setCurrentVersion(tx, organizationId, id, versionId) {
        return tx.consentDocument.updateMany({ where: { id, organizationId }, data: { currentVersionId: versionId } });
    },
    version(tx, organizationId, documentId, id) {
        return tx.consentVersion.findFirst({ where: { id, documentId, organizationId } });
    },
    versions(tx, organizationId, documentId) {
        return tx.consentVersion.findMany({ where: { organizationId, documentId }, orderBy: { version: "desc" } });
    },
    versionsByIds(tx, organizationId, ids) {
        return tx.consentVersion.findMany({ where: { organizationId, id: { in: ids } } });
    },
    async maxVersion(tx, documentId) {
        return (await tx.consentVersion.aggregate({ where: { documentId }, _max: { version: true } }))._max.version ?? 0;
    },
    createVersion(tx, data) {
        return tx.consentVersion.create({ data });
    },
    /** Highest material version per document: the threshold below which an acceptance is OUTDATED. */
    async lastMaterial(tx, documentIds) {
        const rows = await tx.consentVersion.groupBy({ by: ["documentId"], where: { documentId: { in: documentIds }, materialChange: true }, _max: { version: true } });
        return new Map(rows.map((row) => [row.documentId, row._max.version ?? 0]));
    },
    /** The latest grant (highest seq) of each person and document, with its version number and revocation. */
    async latestGrants(tx, organizationId, filter) {
        const rows = await tx.$queryRaw(Prisma.sql `
      SELECT DISTINCT ON (g."documentId", g."userId") g."documentId", g."userId", g."id" AS "grantId", g."versionId", v."version", g."grantedAt", r."revokedAt"
      FROM "ConsentGrant" g
      JOIN "ConsentVersion" v ON v."id" = g."versionId"
      LEFT JOIN "ConsentRevocation" r ON r."grantId" = g."id"
      WHERE g."organizationId" = ${organizationId}
        ${filter.documentId ? Prisma.sql `AND g."documentId" = ${filter.documentId}` : Prisma.empty}
        ${filter.userId ? Prisma.sql `AND g."userId" = ${filter.userId}` : Prisma.empty}
        ${filter.userIds ? Prisma.sql `AND g."userId" = ANY(${filter.userIds}::text[])` : Prisma.empty}
      ORDER BY g."documentId", g."userId", g."seq" DESC`);
        return rows.map((row) => ({ ...row, version: Number(row.version) }));
    },
    async nextSeq(tx, organizationId, userId, documentId) {
        return ((await tx.consentGrant.aggregate({ where: { organizationId, userId, documentId }, _max: { seq: true } }))._max.seq ?? 0) + 1;
    },
    createGrant(tx, data) {
        return tx.consentGrant.create({ data });
    },
    grant(tx, organizationId, id) {
        return tx.consentGrant.findFirst({ where: { id, organizationId } });
    },
    revocation(tx, grantId) {
        return tx.consentRevocation.findUnique({ where: { grantId } });
    },
    createRevocation(tx, organizationId, grantId) {
        return tx.consentRevocation.create({ data: { organizationId, grantId } });
    },
    /** A person's own grants, newest first with a deterministic tie-break, each with its revocation time if any. */
    async history(tx, organizationId, userId, take, cursor) {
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
