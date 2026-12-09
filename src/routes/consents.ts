import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { contract } from "../contracts/route.js";
import * as s from "../contracts/schemas.js";
import { consents } from "../modules/consents/service.js";
import { consentStatuses } from "../modules/consents/state.js";

/**
 * Consents (ADR 033), under /organizations/:organizationId/consents. The caller's own consent never takes a user id: the subject is
 * always the signed-in identity. Document management, per-person status and the aggregate need their own consents.* permissions.
 */
const tag = "Consents";
const base = "/organizations/:organizationId/consents";
const documentParams = s.orgParams.extend({ documentId: s.id });
const status = z.enum(consentStatuses);
const purpose = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(64);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const expectedRevision = z.number().int().min(1);
// Coarse transport bound (UTF-16 units); the service enforces the real limit in characters on the canonical text.
const title = z.string().min(1).max(800);
const body = z.string().max(80_000);
const page = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().min(1).max(128).optional() }).strict();

const versionSummary = z.object({ id: s.id, version: z.number().int(), publishedAt: s.date, contentHash: hash, materialChange: z.boolean() });
const version = versionSummary.extend({ documentId: s.id, title: z.string(), body: z.string(), materialReason: z.string(), publishedBy: s.id });
const documentView = z.object({
  id: s.id, purpose, status: z.enum(["ACTIVE", "ARCHIVED"]), draftTitle: z.string(), draftBody: z.string(), draftRevision: z.number().int(),
  currentVersion: versionSummary.nullable(), hasUnpublishedChanges: z.boolean(), createdAt: s.date, updatedAt: s.date,
});
const myConsent = z.object({
  documentId: s.id, purpose, title: z.string(), documentStatus: z.enum(["ACTIVE", "ARCHIVED"]), status, currentVersion: versionSummary,
  grantId: s.id.nullable(), acceptedVersion: z.number().int().nullable(), grantedAt: s.date.nullable(), revokedAt: s.date.nullable(),
});
const grant = z.object({ id: s.id, documentId: s.id, versionId: s.id, version: z.number().int(), grantedAt: s.date });
const counts = z.object(Object.fromEntries(consentStatuses.map((key) => [key, z.number().int().min(0).nullable()])) as Record<(typeof consentStatuses)[number], z.ZodNullable<z.ZodNumber>>);

export async function consentRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------------------------------------------- own consent (identity)
  contract(app, { method: "GET", url: `${base}/me`, tag, summary: "The caller's consent state per offered document (membership required)", service: { scope: "consents:self:read" }, params: s.orgParams, response: z.array(myConsent),
    run: ({ user, params }) => consents.mine(user.id, params.organizationId) });
  contract(app, { method: "GET", url: `${base}/me/history`, tag, summary: "The caller's own acceptances and revocations, newest first (no membership required: the record belongs to the person)", service: { scope: "consents:self:read" }, params: s.orgParams, query: page,
    response: z.object({ items: z.array(z.object({ grantId: s.id, documentId: s.id, purpose: z.string(), version: z.number().int(), grantedAt: s.date, revokedAt: s.date.nullable() })), nextCursor: z.string().nullable() }),
    run: ({ user, params, query }) => consents.history(user.id, params.organizationId, query.limit, query.cursor) });
  contract(app, { method: "GET", url: `${base}/documents/:documentId/versions/:versionId`, tag, summary: "Text of the offered version, or of one the caller accepted (membership required)", service: { scope: "consents:self:read" },
    params: documentParams.extend({ versionId: s.id }), response: version.omit({ publishedBy: true, materialReason: true }),
    run: async ({ user, params }) => consents.versionText(user.id, params.organizationId, params.documentId, params.versionId) });
  contract(app, { method: "POST", url: `${base}/documents/:documentId/accept`, tag, summary: "Accept the current version as the caller; repeating a successful accept returns the same grant (created=false)", service: { scope: "consents:self:write" },
    params: documentParams, body: z.object({ versionId: s.id, contentHash: hash }).strict(), response: z.object({ created: z.boolean(), grant }), rateLimit: 30, perSession: true,
    run: ({ user, params, body }) => consents.accept(user.id, params.organizationId, params.documentId, body) });
  contract(app, { method: "POST", url: `${base}/documents/:documentId/revoke`, tag, summary: "Revoke one named acceptance of the caller; idempotent for that grant, 409 if a newer acceptance exists, 404 if it never existed", service: { scope: "consents:self:write" },
    params: documentParams, body: z.object({ grantId: s.id }).strict(), response: myConsent, rateLimit: 30, perSession: true,
    run: ({ user, params, body }) => consents.revoke(user.id, params.organizationId, params.documentId, body.grantId) });

  // ----------------------------------------------------------------------------------------------------------- management
  contract(app, { method: "GET", url: `${base}/documents`, tag, summary: "Documents with drafts (needs consents.documents.read)", params: s.orgParams, response: z.array(documentView),
    run: ({ user, params }) => consents.documents(user.id, params.organizationId) });
  contract(app, { method: "POST", url: `${base}/documents`, tag, summary: "Create a document as a draft (needs consents.documents.manage)", params: s.orgParams, status: 201,
    body: z.object({ purpose, title, body: body.optional() }).strict(), response: documentView,
    run: ({ user, params, body: input }) => consents.create(user.id, params.organizationId, input) });
  contract(app, { method: "GET", url: `${base}/documents/:documentId`, tag, summary: "One document with its draft (needs consents.documents.read)", params: documentParams, response: documentView,
    run: ({ user, params }) => consents.document(user.id, params.organizationId, params.documentId) });
  contract(app, { method: "PATCH", url: `${base}/documents/:documentId`, tag, summary: "Edit the draft with optimistic concurrency (needs consents.documents.manage)", params: documentParams,
    body: z.object({ title: title.optional(), body: body.optional(), expectedRevision }).strict(), response: documentView,
    run: ({ user, params, body: input }) => consents.updateDraft(user.id, params.organizationId, params.documentId, input) });
  contract(app, { method: "POST", url: `${base}/documents/:documentId/archive`, tag, summary: "Archive: stop offering it and stop processing that depends on it; grants and history are kept (needs consents.documents.manage)",
    params: documentParams, response: documentView, run: ({ user, params }) => consents.archive(user.id, params.organizationId, params.documentId) });
  contract(app, { method: "POST", url: `${base}/documents/:documentId/publish`, tag, summary: "Freeze the draft as the next immutable version (needs consents.documents.publish)", params: documentParams, status: 201,
    body: z.object({ expectedRevision, materialChange: z.boolean(), justification: z.string().min(1).max(500) }).strict(), response: version,
    run: ({ user, params, body: input }) => consents.publish(user.id, params.organizationId, params.documentId, input) });
  contract(app, { method: "GET", url: `${base}/documents/:documentId/versions`, tag, summary: "Published versions, newest first (needs consents.documents.read)", params: documentParams, response: z.array(version),
    run: ({ user, params }) => consents.versions(user.id, params.organizationId, params.documentId) });

  // ----------------------------------------------------------------------------------------------------------------- reporting
  contract(app, { method: "GET", url: `${base}/status`, tag, summary: "Consent state per member, no text; each read is audited (needs consents.status.read)", params: s.orgParams,
    query: page.extend({ documentId: s.id }).strict(),
    response: z.object({ items: z.array(z.object({ userId: s.id, status, acceptedVersion: z.number().int().nullable(), grantedAt: s.date.nullable(), revokedAt: s.date.nullable() })), nextCursor: z.string().nullable() }),
    run: ({ user, params, query }) => consents.status(user.id, params.organizationId, query.documentId, query.limit, query.cursor) });
  contract(app, { method: "GET", url: `${base}/summary`, tag, summary: "Aggregate counts per document with small-cell suppression: null = suppressed, 0 = none (needs consents.summary.read)", params: s.orgParams, query: z.object({}).strict(),
    response: z.array(z.object({ documentId: s.id, purpose, documentStatus: z.enum(["ACTIVE", "ARCHIVED"]), counts, minimumGroupSize: z.number().int() })),
    run: ({ user, params }) => consents.summary(user.id, params.organizationId) });
}
