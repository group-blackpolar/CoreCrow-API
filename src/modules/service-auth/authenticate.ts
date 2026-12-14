import type { FastifyRequest } from "fastify";
import { prisma } from "../../lib/database.js";
import { fail } from "../../shared/errors.js";
import { identities } from "../identity/repository.js";
import { serviceAuthEnabled, serviceAuthEnvironment, type ServiceScope } from "./scopes.js";
import { setServiceContext } from "./context.js";
import { sha256 } from "./token.js";
import { isIP } from "node:net";

export const TOKEN_SHAPE = /^Bearer (svc_[a-f0-9]{64})$/;
export const HANDLE_SHAPE = /^p1ds_[A-Za-z0-9_-]{43}$/;
const minute = 60_000;

/**
 * Authenticates the SERVICE of a request (never a person). The credential is the opaque access token in `Authorization`; ambient
 * credentials are refused so a browser (cookies) can never reach a service route. Checked on every call against PostgreSQL: a
 * suspended service, revoked token or revoked grant stops working immediately.
 */
export async function authenticateService(request: FastifyRequest, scope: ServiceScope) {
  if (!serviceAuthEnabled()) fail(404, "NOT_FOUND", "Not found");
  if (request.headers.cookie) fail(403, "SERVICE_CHANNEL_NO_COOKIES", "Service requests do not accept cookies");
  const bearer = TOKEN_SHAPE.exec(request.headers.authorization ?? "");
  if (!bearer) fail(401, "UNAUTHENTICATED", "A service token is required");
  const token = await prisma.serviceAccessToken.findUnique({ where: { tokenHash: sha256(bearer[1]!) }, include: { service: true } });
  if (!token || token.revokedAt || token.expiresAt <= new Date() || token.service.status !== "ACTIVE" || token.service.environment !== serviceAuthEnvironment())
    fail(401, "UNAUTHENTICATED", "Invalid service token");
  if (!token.scopes.includes(scope)) fail(403, "SCOPE_DENIED", "The service token does not carry this capability");
  const organizationId = (request.params as { organizationId?: string } | undefined)?.organizationId;
  if (organizationId) {
    const grant = await prisma.serviceOrganizationGrant.findUnique({ where: { serviceId_organizationId: { serviceId: token.serviceId, organizationId } } });
    if (!grant || grant.revokedAt || !grant.scopes.includes(scope)) fail(403, "SERVICE_ORG_NOT_GRANTED", "The service is not authorized for this organization");
  }
  let clientIp: string | undefined;
  const asserted = request.headers["x-client-ip"];
  if (typeof asserted === "string" && token.scopes.includes("client-ip:assert") && isIP(asserted.trim())) clientIp = asserted.trim();
  const context = { serviceId: token.serviceId, serviceSlug: token.service.slug, scopes: token.scopes, ...(clientIp ? { clientIp } : {}) };
  setServiceContext(request, context);
  return { service: token.service, context };
}

/** The person behind a delegated request: a live DelegatedSession of THIS service, a live Better Auth session and an active account. */
export async function delegatedUser(request: FastifyRequest, serviceId: string) {
  const handle = request.headers["x-delegated-session"];
  if (typeof handle !== "string" || !HANDLE_SHAPE.test(handle)) fail(401, "DELEGATION_INVALID", "A delegated session is required");
  const now = new Date();
  const row = await prisma.delegatedSession.findUnique({ where: { handleHash: sha256(handle) } });
  if (!row || row.serviceId !== serviceId || row.idleExpiresAt <= now || row.absoluteExpiresAt <= now) fail(401, "DELEGATION_INVALID", "The delegated session is not valid");
  const session = await prisma.session.findUnique({ where: { id: row.sessionId }, select: { expiresAt: true } });
  if (!session || session.expiresAt <= now) fail(401, "DELEGATION_INVALID", "The delegated session is not valid");
  const user = await identities.get(row.userId);
  if (!user || !user.emailVerified) fail(401, "DELEGATION_INVALID", "The delegated session is not valid");
  if (user.status !== "ACTIVE") fail(403, "ACCOUNT_SUSPENDED", "The account is suspended");
  if (user.passwordChangeRequired) fail(403, "PASSWORD_CHANGE_REQUIRED", "Change the temporary password before continuing");
  // Sliding idle window, capped by the absolute limit; written at most once a minute.
  if (now.getTime() - row.lastSeenAt.getTime() > minute) {
    const service = await prisma.serviceIdentity.findUnique({ where: { id: serviceId }, select: { sessionIdleSeconds: true } });
    const idle = new Date(Math.min(now.getTime() + (row.idleSeconds ?? service?.sessionIdleSeconds ?? 1800) * 1000, row.absoluteExpiresAt.getTime()));
    await prisma.delegatedSession.updateMany({ where: { id: row.id }, data: { lastSeenAt: now, idleExpiresAt: idle } });
  }
  request.user = { id: user.id, role: user.role, sessionId: row.sessionId };
  return { user, delegated: row };
}

/** Entry point from `principal()` for `Authorization: Bearer svc_…`: only routes that opted in (`contract({ service })`) accept it. */
export async function delegatedPrincipal(request: FastifyRequest) {
  const config = request.routeOptions?.config as { service?: { scope: ServiceScope } } | undefined;
  if (!config?.service) fail(403, "SERVICE_NOT_ALLOWED", "This operation is not available to services");
  // Operator inspection/reason headers act with platform privileges; a service never carries them.
  if (request.headers["x-platform-inspect"] || request.headers["x-platform-reason"]) fail(403, "SERVICE_NOT_ALLOWED", "Operator headers are not accepted from services");
  const { service } = await authenticateService(request, config.service.scope);
  return (await delegatedUser(request, service.id)).user;
}
