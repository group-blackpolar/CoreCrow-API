import { Prisma } from "../../lib/database.js";
import { DomainError, fail } from "../../shared/errors.js";
import { transaction, type Transaction } from "../../shared/transaction.js";
import { auditRepository } from "../audit/repository.js";
import { authorize } from "../authorization/service.js";
import { tenantAccess } from "../authorization/tenant-access.js";
import { tenantRepository } from "../tenancy/repository.js";
import { consentRepository as repo } from "./repository.js";
import { consentStatuses, effectiveStatus, MINIMUM_GROUP_SIZE, suppressCounts, type ConsentStatus, type LatestGrant } from "./state.js";
import { canonicalText, contentHash } from "./text.js";

/**
 * ADR 033. Authorization model:
 *  - own consent (me, history, version text, accept, revoke) is authorized by the signed-in identity, never by a permission and never
 *    by a user id in the request; accepting also needs membership of an operable organization;
 *  - revoking needs only the identity that owns the grant, so leaving or losing an organization cannot make a consent irrevocable;
 *  - document management, per-person status and the aggregate each have their own permission.
 * Write paths run in READ COMMITTED behind explicit locks (see repository.lockPerson); audit rows commit with the change and carry
 * identifiers only: never the text, cookies, tokens or personal data.
 */
const ONE_TRANSACTION = { isolationLevel: "ReadCommitted" } as const;
const TARGET = "ConsentDocument";

type Document = NonNullable<Awaited<ReturnType<typeof repo.document>>>;
type Version = NonNullable<Awaited<ReturnType<typeof repo.version>>>;

const versionSummary = (v: Version) => ({ id: v.id, version: v.version, publishedAt: v.publishedAt, contentHash: v.contentHash, materialChange: v.materialChange });
const versionView = (v: Version) => ({ ...versionSummary(v), documentId: v.documentId, title: v.title, body: v.body, materialReason: v.materialReason, publishedBy: v.publishedBy });
const documentView = (d: Document, current: Version | null) => ({
  id: d.id, purpose: d.purpose, status: d.status, draftTitle: d.draftTitle, draftBody: d.draftBody, draftRevision: d.draftRevision,
  currentVersion: current ? versionSummary(current) : null, hasUnpublishedChanges: current ? contentHash({ title: d.draftTitle, body: d.draftBody }) !== current.contentHash : true,
  createdAt: d.createdAt, updatedAt: d.updatedAt,
});
const grantView = (g: { id: string; documentId: string; versionId: string; grantedAt: Date }, version: number) => ({ id: g.id, documentId: g.documentId, versionId: g.versionId, version, grantedAt: g.grantedAt });

async function currentVersion(tx: Transaction, d: Document) {
  return d.currentVersionId ? repo.version(tx, d.organizationId, d.id, d.currentVersionId) : null;
}
async function requireDocument(tx: Transaction, organizationId: string, id: string) {
  const document = await repo.document(tx, organizationId, id);
  if (!document) fail(404, "CONSENT_DOCUMENT_NOT_FOUND", "Consent document not found");
  return document;
}
const audit = (tx: Transaction, actorId: string, organizationId: string, action: string, document: { id: string; purpose: string }, extra: Record<string, string | number | boolean> = {}) =>
  auditRepository.append(tx, { actorId, organizationId, action, targetType: TARGET, targetId: document.id, metadata: { documentId: document.id, purpose: document.purpose, ...extra } });

/** The one derivation of a person's state for one document, used by every path. */
async function stateOf(tx: Transaction, organizationId: string, userId: string, documentId: string) {
  const [latest] = await repo.latestGrants(tx, organizationId, { documentId, userId });
  const threshold = (await repo.lastMaterial(tx, [documentId])).get(documentId) ?? 0;
  return { latest: latest ?? null, status: effectiveStatus(latest, threshold) };
}
const myView = (d: Document, current: Version, latest: LatestGrant | null, status: ConsentStatus) => ({
  documentId: d.id, purpose: d.purpose, title: current.title, documentStatus: d.status, status, currentVersion: versionSummary(current),
  grantId: latest?.grantId ?? null, acceptedVersion: latest?.version ?? null, grantedAt: latest?.grantedAt ?? null, revokedAt: latest?.revokedAt ?? null,
});

async function member(tx: Transaction, userId: string, organizationId: string) {
  const found = await tenantAccess.member(tx, organizationId, userId);
  if (!found) fail(404, "NOT_FOUND", "Organization not found");
  return found;
}

export const consents = {
  // ---- own consent -------------------------------------------------------------------------------------------------------------
  /** Documents offered to the person (published, active) plus archived ones they still hold an unrevoked consent for, so they can withdraw it. */
  mine(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      const latest = await repo.latestGrants(tx, organizationId, { userId });
      const heldArchived = latest.filter((row) => !row.revokedAt).map((row) => row.documentId);
      const documents = (await repo.documents(tx, organizationId)).filter((d) => d.currentVersionId && (d.status === "ACTIVE" || heldArchived.includes(d.id)));
      const versions = new Map((await repo.versionsByIds(tx, organizationId, documents.map((d) => d.currentVersionId!))).map((v) => [v.id, v]));
      const thresholds = await repo.lastMaterial(tx, documents.map((d) => d.id));
      return documents.map((d) => {
        const mineLatest = latest.find((row) => row.documentId === d.id) ?? null;
        return myView(d, versions.get(d.currentVersionId!)!, mineLatest, effectiveStatus(mineLatest, thresholds.get(d.id) ?? 0));
      });
    });
  },

  /**
   * The history belongs to the person: whoever holds records here can read them without being a member (and from any network).
   * Someone with no record at all is treated like any other organization route: members get an empty list, everyone else the usual
   * 404/403, so this route is never an oracle for an organization's existence and the authorization matrix (RM-082) holds.
   */
  history(userId: string, organizationId: string, limit: number, cursor?: string) {
    return transaction(async (tx) => {
      const rows = await repo.history(tx, organizationId, userId, limit, cursor);
      if (!rows.length && !cursor) await member(tx, userId, organizationId);
      const page = rows.slice(0, limit);
      const [documents, versions] = await Promise.all([repo.documents(tx, organizationId, page.map((r) => r.documentId)), repo.versionsByIds(tx, organizationId, page.map((r) => r.versionId))]);
      return {
        items: page.map((row) => ({
          grantId: row.id, documentId: row.documentId, purpose: documents.find((d) => d.id === row.documentId)?.purpose ?? "",
          version: versions.find((v) => v.id === row.versionId)?.version ?? 0, grantedAt: row.grantedAt, revokedAt: row.revokedAt,
        })),
        nextCursor: rows.length > limit ? page.at(-1)!.id : null,
      };
    });
  },

  /** Text of a published version: the current one, or one the person accepted. Drafts are never visible here. */
  versionText(userId: string, organizationId: string, documentId: string, versionId: string) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      const document = await requireDocument(tx, organizationId, documentId);
      const version = await repo.version(tx, organizationId, documentId, versionId);
      if (!version) fail(404, "CONSENT_VERSION_NOT_FOUND", "Consent version not found");
      const offered = document.status === "ACTIVE" && document.currentVersionId === version.id;
      const accepted = !offered && (await tx.consentGrant.count({ where: { organizationId, documentId, userId, versionId } })) > 0;
      if (!offered && !accepted) fail(404, "CONSENT_VERSION_NOT_FOUND", "Consent version not found");
      return versionView(version);
    }, { isolationLevel: "ReadCommitted" });
  },

  accept(userId: string, organizationId: string, documentId: string, input: { versionId: string; contentHash: string }) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      const organization = await tenantRepository.organization(tx, organizationId);
      if (!organization) fail(404, "NOT_FOUND", "Organization not found");
      tenantAccess.requireOperable(organization, "consents.accept");
      await repo.lockPerson(tx, organizationId, userId, documentId);
      if (!(await repo.lockDocument(tx, organizationId, documentId, "share"))) fail(404, "CONSENT_DOCUMENT_NOT_FOUND", "Consent document not found");
      const document = await requireDocument(tx, organizationId, documentId);
      if (document.status !== "ACTIVE") fail(409, "CONSENT_DOCUMENT_ARCHIVED", "This consent document is archived");
      if (!document.currentVersionId) fail(404, "CONSENT_VERSION_NOT_FOUND", "Consent version not found");
      if (input.versionId !== document.currentVersionId) fail(409, "CONSENT_VERSION_NOT_CURRENT", "A newer version is available; review it before accepting");
      const version = (await repo.version(tx, organizationId, documentId, document.currentVersionId))!;
      if (input.contentHash !== version.contentHash) fail(409, "CONSENT_CONTENT_MISMATCH", "The text you reviewed is not the published text");
      const { latest } = await stateOf(tx, organizationId, userId, documentId);
      // Retrying an accept that already succeeded is a no-op: no new grant, no second audit event.
      if (latest && !latest.revokedAt && latest.versionId === version.id) return { created: false, grant: grantView({ id: latest.grantId, documentId, versionId: latest.versionId, grantedAt: latest.grantedAt }, version.version) };
      const grant = await repo.createGrant(tx, { organizationId, documentId, versionId: version.id, userId, seq: await repo.nextSeq(tx, organizationId, userId, documentId) });
      await audit(tx, userId, organizationId, "consent.grant", document, { versionId: version.id, version: version.version });
      return { created: true, grant: grantView(grant, version.version) };
    }, ONE_TRANSACTION);
  },

  /**
   * Revoke one named grant of the signed-in person. Naming the grant makes a delayed retry harmless: it can only ever act on that
   * grant, never on a newer acceptance. No membership, organization state or network rule is required: leaving, suspension or
   * archiving of an organization must not make a consent irrevocable, and the operation exposes nothing but the person's own record.
   */
  revoke(userId: string, organizationId: string, documentId: string, grantId: string) {
    return transaction(async (tx) => {
      await repo.lockPerson(tx, organizationId, userId, documentId);
      const grant = await repo.grant(tx, organizationId, grantId);
      if (!grant || grant.userId !== userId || grant.documentId !== documentId) fail(404, "CONSENT_GRANT_NOT_FOUND", "Consent not found");
      const document = await requireDocument(tx, organizationId, documentId);
      if (!(await repo.revocation(tx, grant.id))) {
        const { latest } = await stateOf(tx, organizationId, userId, documentId);
        if (latest?.grantId !== grant.id) fail(409, "CONSENT_GRANT_SUPERSEDED", "A newer acceptance exists; review the current state first");
        await repo.createRevocation(tx, organizationId, grant.id);
        await audit(tx, userId, organizationId, "consent.revoke", document, { versionId: grant.versionId });
      }
      const current = await currentVersion(tx, document);
      const { latest, status } = await stateOf(tx, organizationId, userId, documentId);
      return myView(document, current ?? (await repo.version(tx, organizationId, documentId, grant.versionId))!, latest, status);
    }, ONE_TRANSACTION);
  },

  /** For other modules: processing that depends on a purpose must call this inside its own transaction. Fails closed with 403 CONSENT_REQUIRED. */
  async require(tx: Transaction, input: { organizationId: string; userId: string; purpose: string }) {
    const deny = (reason: string): never => { throw new DomainError(403, "CONSENT_REQUIRED", "A current consent is required for this operation", { reason }); };
    if (!(await tenantRepository.membership(tx, input.organizationId, input.userId))) deny("NOT_A_MEMBER");
    const document = await repo.documentByPurpose(tx, input.organizationId, input.purpose);
    if (!document?.currentVersionId) return deny("DOCUMENT_UNAVAILABLE");
    // Archiving withdraws the purpose: processing stops, grants and history stay untouched.
    if (document.status !== "ACTIVE") return deny("DOCUMENT_ARCHIVED");
    const { status } = await stateOf(tx, input.organizationId, input.userId, document.id);
    if (status !== "ACTIVE") deny(status);
  },

  /** For other modules that already authorized the caller: each person's state for the published document of a purpose. */
  async statusesFor(tx: Transaction, organizationId: string, purpose: string, userIds: string[]): Promise<Map<string, ConsentStatus>> {
    const document = await repo.documentByPurpose(tx, organizationId, purpose);
    if (!document?.currentVersionId || !userIds.length) return new Map(userIds.map((id) => [id, "NONE" as const]));
    const latest = new Map((await repo.latestGrants(tx, organizationId, { documentId: document.id, userIds })).map((row) => [row.userId, row]));
    const threshold = (await repo.lastMaterial(tx, [document.id])).get(document.id) ?? 0;
    return new Map(userIds.map((id) => [id, effectiveStatus(latest.get(id), threshold)]));
  },

  // ---- document management -----------------------------------------------------------------------------------------------------
  documents(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.documents.read");
      const documents = await repo.documents(tx, organizationId);
      const versions = new Map((await repo.versionsByIds(tx, organizationId, documents.flatMap((d) => (d.currentVersionId ? [d.currentVersionId] : [])))).map((v) => [v.id, v]));
      return documents.map((d) => documentView(d, d.currentVersionId ? versions.get(d.currentVersionId) ?? null : null));
    });
  },
  document(userId: string, organizationId: string, id: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.documents.read");
      const d = await requireDocument(tx, organizationId, id);
      return documentView(d, await currentVersion(tx, d));
    });
  },
  versions(userId: string, organizationId: string, id: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.documents.read");
      await requireDocument(tx, organizationId, id);
      return (await repo.versions(tx, organizationId, id)).map(versionView);
    });
  },
  create(userId: string, organizationId: string, input: { purpose: string; title: string; body?: string }) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.documents.manage");
      const text = canonicalText({ title: input.title, body: input.body ?? "" }, false);
      try {
        const d = await repo.createDocument(tx, { organizationId, purpose: input.purpose, draftTitle: text.title, draftBody: text.body, createdBy: userId });
        await audit(tx, userId, organizationId, "consent.document.create", d);
        return documentView(d, null);
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") fail(409, "CONSENT_PURPOSE_TAKEN", "A document for this purpose already exists");
        throw error;
      }
    });
  },
  updateDraft(userId: string, organizationId: string, id: string, input: { title?: string; body?: string; expectedRevision: number }) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.documents.manage");
      const before = await requireDocument(tx, organizationId, id);
      if (before.status !== "ACTIVE") fail(409, "CONSENT_DOCUMENT_ARCHIVED", "This consent document is archived");
      const text = canonicalText({ title: input.title ?? before.draftTitle, body: input.body ?? before.draftBody }, false);
      const changed = await repo.updateDraft(tx, organizationId, id, input.expectedRevision, { draftTitle: text.title, draftBody: text.body });
      if (!changed.count) throw new DomainError(409, "DRAFT_REVISION_CONFLICT", "The draft changed since you opened it", { currentRevision: before.draftRevision });
      const d = await requireDocument(tx, organizationId, id);
      await audit(tx, userId, organizationId, "consent.document.update", d, { draftRevision: d.draftRevision });
      return documentView(d, await currentVersion(tx, d));
    }, ONE_TRANSACTION);
  },
  archive(userId: string, organizationId: string, id: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.documents.manage");
      if (!(await repo.lockDocument(tx, organizationId, id, "update"))) fail(404, "CONSENT_DOCUMENT_NOT_FOUND", "Consent document not found");
      const changed = await repo.archive(tx, organizationId, id);
      const d = await requireDocument(tx, organizationId, id);
      if (changed.count) await audit(tx, userId, organizationId, "consent.document.archive", d);
      return documentView(d, await currentVersion(tx, d));
    }, ONE_TRANSACTION);
  },
  publish(userId: string, organizationId: string, id: string, input: { expectedRevision: number; materialChange: boolean; justification: string }) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.documents.publish");
      if (!(await repo.lockDocument(tx, organizationId, id, "update"))) fail(404, "CONSENT_DOCUMENT_NOT_FOUND", "Consent document not found");
      const document = await requireDocument(tx, organizationId, id);
      if (document.status !== "ACTIVE") fail(409, "CONSENT_DOCUMENT_ARCHIVED", "This consent document is archived");
      if (document.draftRevision !== input.expectedRevision) throw new DomainError(409, "DRAFT_REVISION_CONFLICT", "The draft changed since you opened it", { currentRevision: document.draftRevision });
      const text = canonicalText({ title: document.draftTitle, body: document.draftBody }, true);
      const hash = contentHash(text);
      const previous = await currentVersion(tx, document);
      if (previous?.contentHash === hash) fail(422, "CONSENT_NO_CHANGES", "The draft is identical to the published version");
      const number = (await repo.maxVersion(tx, id)) + 1;
      // The first version is material by definition; later ones are what the publisher classifies, and the reason is recorded.
      const version = await repo.createVersion(tx, { organizationId, documentId: id, version: number, ...text, contentHash: hash, materialChange: number === 1 ? true : input.materialChange, materialReason: input.justification.trim(), publishedBy: userId });
      await repo.setCurrentVersion(tx, organizationId, id, version.id);
      await audit(tx, userId, organizationId, "consent.version.publish", document, { versionId: version.id, version: version.version, materialChange: version.materialChange });
      return versionView(version);
    }, ONE_TRANSACTION);
  },

  // ---- reporting ---------------------------------------------------------------------------------------------------------------
  /** One person per row, no text. Every read is audited (documentId and row count only). */
  status(userId: string, organizationId: string, documentId: string, limit: number, cursor?: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.status.read");
      const document = await requireDocument(tx, organizationId, documentId);
      const rows = await tenantRepository.memberUserIdsPage(tx, organizationId, cursor, limit + 1);
      const page = rows.slice(0, limit).map((row) => row.userId);
      const latest = new Map((await repo.latestGrants(tx, organizationId, { documentId, userIds: page })).map((row) => [row.userId, row]));
      const threshold = (await repo.lastMaterial(tx, [documentId])).get(documentId) ?? 0;
      await audit(tx, userId, organizationId, "consent.status.view", document, { rows: page.length });
      return {
        items: page.map((id) => {
          const grant = latest.get(id) ?? null;
          return { userId: id, status: effectiveStatus(grant, threshold), acceptedVersion: grant?.version ?? null, grantedAt: grant?.grantedAt ?? null, revokedAt: grant?.revokedAt ?? null };
        }),
        nextCursor: rows.length > limit ? page.at(-1)! : null,
      };
    });
  },

  /** Aggregate per document over current members, without identifiers; suppression happens here, never at the caller's request. */
  summary(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "consents.summary.read");
      const members = (await tenantRepository.memberUserIds(tx, organizationId)).map((row) => row.userId);
      const memberSet = new Set(members);
      const documents = (await repo.documents(tx, organizationId)).filter((d) => d.currentVersionId);
      const thresholds = await repo.lastMaterial(tx, documents.map((d) => d.id));
      const result = [];
      for (const document of documents) {
        const counts = Object.fromEntries(consentStatuses.map((status) => [status, 0])) as Record<ConsentStatus, number>;
        const latest = new Map((await repo.latestGrants(tx, organizationId, { documentId: document.id })).map((row) => [row.userId, row]));
        for (const id of memberSet) counts[effectiveStatus(latest.get(id), thresholds.get(document.id) ?? 0)]++;
        result.push({ documentId: document.id, purpose: document.purpose, documentStatus: document.status, counts: suppressCounts(counts), minimumGroupSize: MINIMUM_GROUP_SIZE });
      }
      await auditRepository.append(tx, { actorId: userId, organizationId, action: "consent.summary.view", targetType: "Organization", targetId: organizationId, metadata: { documents: result.length } });
      return result;
    });
  },
};
