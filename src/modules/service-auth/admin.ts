import { importJWK, type JWK } from "jose";
import { prisma } from "../../lib/database.js";
import { DomainError } from "../../shared/errors.js";
import { transaction } from "../../shared/transaction.js";
import { auditRepository } from "../audit/repository.js";
import { isServiceScope } from "./scopes.js";

/**
 * Operator actions (ADR 034 phase 1: no HTTP administration API; run through scripts/service-admin.mjs). Each one is audited.
 * A service starts with NO scopes beyond what is passed, NO organizations and NO keys.
 */
const audit = (action: string, targetId: string, metadata: Record<string, string | string[] | number | boolean | null>) => transaction((tx) => auditRepository.append(tx, { action, targetType: "service", targetId, metadata }));
const scopesOf = (scopes: string[]) => {
  const bad = scopes.find((scope) => !isServiceScope(scope));
  if (bad) throw new DomainError(400, "UNKNOWN_SCOPE", `Unknown scope ${bad}`);
  return [...new Set(scopes)];
};

export const serviceAdmin = {
  async create(input: { slug: string; name: string; environment: "local" | "staging" | "production"; scopes: string[]; sessionIdleSeconds?: number; sessionAbsoluteSeconds?: number }) {
    const service = await prisma.serviceIdentity.create({ data: { slug: input.slug, name: input.name, environment: input.environment, maxScopes: scopesOf(input.scopes), ...(input.sessionIdleSeconds ? { sessionIdleSeconds: input.sessionIdleSeconds } : {}), ...(input.sessionAbsoluteSeconds ? { sessionAbsoluteSeconds: input.sessionAbsoluteSeconds } : {}) } });
    await audit("service.admin.create", service.id, { slug: service.slug, environment: service.environment, scopes: service.maxScopes });
    return service;
  },
  /** Registers a PUBLIC key. A JWK carrying private material (`d`) is refused. */
  async addCredential(input: { serviceId: string; kid: string; alg: "ES256" | "EdDSA"; publicJwk: JWK; expiresAt: Date; notBefore?: Date }) {
    if ("d" in input.publicJwk || "p" in input.publicJwk || "k" in input.publicJwk) throw new DomainError(400, "PRIVATE_KEY_REFUSED", "Only public keys may be registered");
    await importJWK(input.publicJwk, input.alg); // must be a valid key for the algorithm
    if (input.expiresAt.getTime() - Date.now() > 400 * 86_400_000) throw new DomainError(400, "CREDENTIAL_TOO_LONG", "Credentials expire within 13 months");
    const credential = await prisma.serviceCredential.create({ data: { serviceId: input.serviceId, kid: input.kid, alg: input.alg, publicJwk: input.publicJwk as object, expiresAt: input.expiresAt, ...(input.notBefore ? { notBefore: input.notBefore } : {}) } });
    await audit("service.admin.credential.add", input.serviceId, { kid: input.kid, alg: input.alg });
    return credential;
  },
  async revokeCredential(serviceId: string, kid: string) {
    await prisma.serviceCredential.update({ where: { serviceId_kid: { serviceId, kid } }, data: { revokedAt: new Date() } });
    await audit("service.admin.credential.revoke", serviceId, { kid });
  },
  async grant(input: { serviceId: string; organizationId: string; scopes: string[] }) {
    const service = await prisma.serviceIdentity.findUniqueOrThrow({ where: { id: input.serviceId } });
    const scopes = scopesOf(input.scopes);
    if (scopes.some((scope) => !service.maxScopes.includes(scope))) throw new DomainError(400, "SCOPE_ABOVE_CEILING", "A grant cannot exceed the service ceiling");
    await prisma.serviceOrganizationGrant.upsert({ where: { serviceId_organizationId: { serviceId: input.serviceId, organizationId: input.organizationId } }, create: { ...input, scopes }, update: { scopes, revokedAt: null } });
    await audit("service.admin.grant", input.serviceId, { organizationId: input.organizationId, scopes });
  },
  async revokeGrant(serviceId: string, organizationId: string) {
    await prisma.serviceOrganizationGrant.update({ where: { serviceId_organizationId: { serviceId, organizationId } }, data: { revokedAt: new Date() } });
    await audit("service.admin.grant.revoke", serviceId, { organizationId });
  },
  /** Replaces the service ceiling (when the product gains capabilities). Organization grants are changed separately with `grant`. */
  async setScopes(serviceId: string, scopes: string[]) {
    const maxScopes = scopesOf(scopes);
    await prisma.serviceIdentity.update({ where: { id: serviceId }, data: { maxScopes } });
    await audit("service.admin.scopes", serviceId, { scopes: maxScopes });
  },
  /** Suspend/revoke takes effect on the next request (tokens are looked up in PostgreSQL every time) and ends its delegated sessions. */
  async setStatus(serviceId: string, status: "ACTIVE" | "SUSPENDED" | "REVOKED") {
    await prisma.serviceIdentity.update({ where: { id: serviceId }, data: { status } });
    if (status !== "ACTIVE") {
      const rows = await prisma.delegatedSession.findMany({ where: { serviceId }, select: { sessionId: true } });
      await prisma.session.deleteMany({ where: { id: { in: rows.map((row) => row.sessionId) } } });
      await prisma.serviceAccessToken.updateMany({ where: { serviceId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await audit("service.admin.status", serviceId, { status });
  },
};
