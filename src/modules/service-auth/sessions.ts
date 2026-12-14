import { randomBytes, createHash } from "node:crypto";
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { APIError } from "better-auth/api";
import { auth } from "../../lib/auth.js";
import { prisma } from "../../lib/database.js";
import { DomainError, fail } from "../../shared/errors.js";
import { withRequestContext, type Network } from "../../shared/request-context.js";
import { transaction, type Transaction } from "../../shared/transaction.js";
import { auditRepository } from "../audit/repository.js";
import { identities } from "../identity/repository.js";
import { tenantRepository } from "../tenancy/repository.js";
import { authorizationGroups } from "../authorization/groups-service.js";
import { authenticateService, delegatedUser } from "./authenticate.js";
import { hit } from "./limiter.js";
import { MAX_HANDLES_PER_PERSON } from "./scopes.js";
import { sha256 } from "./token.js";

const newHandle = () => `p1ds_${randomBytes(32).toString("base64url")}`;
const emailKey = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 32);

/**
 * Signs a person in THROUGH a service. Better Auth is used by its documented server API (`auth.api`), which has no browser Origin
 * semantics; that is acceptable only because the service itself was authenticated first. The Better Auth session token never leaves
 * CoreCrow: the service receives an opaque handle that is useless without the service's own token. Better Auth's limiter does not see
 * these calls, so the channel enforces its own: per account (independent of IP), per asserted address, per service.
 */
export async function login(request: FastifyRequest, input: { email: string; password: string; clientIp?: string; replaces?: string }) {
  const { service, context } = await authenticateService(request, "session:create");
  if (input.clientIp && !context.scopes.includes("client-ip:assert")) fail(403, "SCOPE_DENIED", "The service token may not assert client addresses");
  if (input.clientIp && !isIP(input.clientIp)) fail(400, "INVALID_CLIENT_IP", "clientIp must be an IP address");
  const ip = input.clientIp ?? request.ip;
  const key = `${service.id}:${emailKey(input.email)}`;
  if (!hit(`login:account:${key}`, 3, 10_000) || !hit(`login:account-hour:${key}`, 20, 3_600_000) || !hit(`login:ip:${service.id}:${ip}`, 10, 60_000) || !hit(`login:service:${service.id}`, 300, 60_000))
    throw new DomainError(429, "RATE_LIMITED", "Too many sign-in attempts");

  const network: Network = { ip, userAgent: null, deviceToken: null, outcome: {} };
  let sessionToken: string;
  try {
    const result = await withRequestContext(request.id, () => auth.api.signInEmail({ body: { email: input.email, password: input.password }, headers: new Headers() }), undefined, network);
    sessionToken = (result as { token?: string }).token ?? "";
  } catch (error) {
    if (network.outcome.denied) throw new DomainError(network.outcome.denied.status, network.outcome.denied.code, network.outcome.denied.message);
    if (error instanceof APIError) {
      const code = (error.body as { code?: string } | undefined)?.code ?? "";
      if (code === "EMAIL_NOT_VERIFIED") fail(403, "EMAIL_NOT_VERIFIED", "Verify the email before signing in");
      if (error.statusCode === 401 || error.statusCode === 400 || code === "INVALID_EMAIL_OR_PASSWORD") fail(401, "INVALID_CREDENTIALS", "Invalid email or password");
    }
    throw error;
  }
  const denied = network.outcome.denied;
  if (denied) throw new DomainError(denied.status, denied.code, denied.message);
  const session = sessionToken ? await prisma.session.findUnique({ where: { token: sessionToken }, select: { id: true, userId: true } }) : null;
  if (!session) fail(502, "SESSION_UNAVAILABLE", "The session could not be created");
  const user = await identities.get(session.userId);
  const rejection = !user ? { status: 401, code: "INVALID_CREDENTIALS" } : user.status !== "ACTIVE" ? { status: 403, code: "ACCOUNT_SUSPENDED" } : user.passwordChangeRequired ? { status: 403, code: "PASSWORD_CHANGE_REQUIRED" } : null;
  if (rejection || !user) {
    await prisma.session.deleteMany({ where: { id: session.id } });
    throw new DomainError(rejection?.status ?? 401, rejection?.code ?? "INVALID_CREDENTIALS", "Sign-in is not allowed for this account");
  }

  const handle = newHandle();
  const now = new Date();
  const absoluteExpiresAt = new Date(now.getTime() + service.sessionAbsoluteSeconds * 1000);
  const idleExpiresAt = new Date(Math.min(now.getTime() + service.sessionIdleSeconds * 1000, absoluteExpiresAt.getTime()));
  await transaction(async (tx) => {
    // Re-login replaces the handle the browser still held (no session fixation, no orphan): same service only.
    const doomed: string[] = [];
    if (input.replaces && /^p1ds_[A-Za-z0-9_-]{43}$/.test(input.replaces)) {
      const old = await tx.delegatedSession.findUnique({ where: { handleHash: sha256(input.replaces) } });
      if (old && old.serviceId === service.id) doomed.push(old.sessionId);
    }
    const live = await tx.delegatedSession.findMany({ where: { serviceId: service.id, userId: user.id }, orderBy: { createdAt: "asc" }, select: { sessionId: true } });
    for (const row of live.slice(0, Math.max(0, live.length - (MAX_HANDLES_PER_PERSON - 1)))) doomed.push(row.sessionId);
    if (doomed.length) await tx.session.deleteMany({ where: { id: { in: doomed } } });
    await tx.delegatedSession.create({ data: { serviceId: service.id, userId: user.id, sessionId: session.id, handleHash: sha256(handle), idleExpiresAt, absoluteExpiresAt, ...(input.clientIp ? { clientIp: input.clientIp } : {}) } });
    await auditRepository.append(tx, { actorId: user.id, action: "service.session.create", targetType: "service", targetId: service.id, metadata: { serviceId: service.id, serviceSlug: service.slug, replaced: doomed.length, clientIpAsserted: Boolean(input.clientIp) } });
  });
  return { handle, user: { id: user.id, email: user.email, name: user.name }, idleExpiresAt, absoluteExpiresAt };
}

/**
 * ADR 036. Opens a delegated session for a person who has no credential (device-bound pilot participant), inside the caller's
 * transaction. The Better Auth session row exists only so every existing check (FK cascade, revocation, expiry) applies unchanged;
 * its token never leaves CoreCrow, exactly like a password sign-in through the channel.
 */
export async function openDelegatedSession(tx: Transaction, input: { serviceId: string; userId: string; idleSeconds: number; absoluteSeconds: number; clientIp?: string }) {
  const handle = newHandle();
  const now = Date.now();
  const absoluteExpiresAt = new Date(now + input.absoluteSeconds * 1000);
  const idleExpiresAt = new Date(Math.min(now + input.idleSeconds * 1000, absoluteExpiresAt.getTime()));
  const session = await tx.session.create({ data: { userId: input.userId, token: randomBytes(32).toString("base64url"), expiresAt: absoluteExpiresAt, ipAddress: input.clientIp ?? null } });
  await tx.delegatedSession.create({ data: { serviceId: input.serviceId, userId: input.userId, sessionId: session.id, handleHash: sha256(handle), idleExpiresAt, absoluteExpiresAt, idleSeconds: input.idleSeconds, ...(input.clientIp ? { clientIp: input.clientIp } : {}) } });
  return { handle, idleExpiresAt, absoluteExpiresAt };
}

/** The person's identity plus, per organization granted to THIS service and where the person is an active member, role and effective permissions. */
export async function current(request: FastifyRequest) {
  const { service } = await authenticateService(request, "session:validate");
  const { user, delegated } = await delegatedUser(request, service.id);
  const grants = await prisma.serviceOrganizationGrant.findMany({ where: { serviceId: service.id, revokedAt: null }, select: { organizationId: true } });
  const organizations: Array<{ id: string; slug: string; name: string; role: string; permissions: string[] }> = [];
  for (const grant of grants) {
    const org = await transaction((tx) => tenantRepository.organization(tx, grant.organizationId));
    if (!org || org.status !== "ACTIVE") continue;
    const effective = await authorizationGroups.effective(user.id, org.id).catch(() => null); // not a member (or no access): not listed
    if (effective) organizations.push({ id: org.id, slug: org.slug, name: org.name, role: effective.role, permissions: effective.permissions });
  }
  const fresh = await prisma.delegatedSession.findUnique({ where: { id: delegated.id }, select: { idleExpiresAt: true, absoluteExpiresAt: true } });
  return { user: { id: user.id, email: user.email, name: user.name }, organizations, idleExpiresAt: fresh?.idleExpiresAt ?? delegated.idleExpiresAt, absoluteExpiresAt: fresh?.absoluteExpiresAt ?? delegated.absoluteExpiresAt };
}

/** Deletes the Better Auth session; the delegated row goes with it (FK cascade). 404 means the handle is not (or no longer) valid: confirmed unusable. */
export async function revoke(request: FastifyRequest) {
  const { service } = await authenticateService(request, "session:revoke");
  const handle = request.headers["x-delegated-session"];
  if (typeof handle !== "string" || !/^p1ds_[A-Za-z0-9_-]{43}$/.test(handle)) fail(404, "HANDLE_NOT_FOUND", "No such delegated session");
  const row = await prisma.delegatedSession.findUnique({ where: { handleHash: sha256(handle) } });
  if (!row || row.serviceId !== service.id) fail(404, "HANDLE_NOT_FOUND", "No such delegated session");
  await transaction(async (tx) => {
    await tx.session.deleteMany({ where: { id: row.sessionId } });
    await auditRepository.append(tx, { actorId: row.userId, action: "service.session.revoke", targetType: "service", targetId: service.id, metadata: { serviceId: service.id, serviceSlug: service.slug } });
  });
  return { revoked: true as const };
}
