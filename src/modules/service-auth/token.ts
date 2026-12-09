import { createHash, randomBytes } from "node:crypto";
import { decodeJwt, importJWK, jwtVerify, type JWK } from "jose";
import { prisma } from "../../lib/database.js";
import { DomainError } from "../../shared/errors.js";
import { transaction } from "../../shared/transaction.js";
import { auditRepository } from "../audit/repository.js";
import { ASSERTION_MAX_SECONDS, CLOCK_SKEW_SECONDS, TOKEN_TTL_SECONDS, audienceOf, isServiceScope, serviceAuthEnvironment } from "./scopes.js";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** Every refusal looks the same to the caller (no oracle for "service exists" or "key unknown"); the reason goes to the audit log. */
const refuse = async (reason: string, serviceId?: string): Promise<never> => {
  await transaction((tx) => auditRepository.append(tx, { action: "service.token.denied", targetType: "service", ...(serviceId ? { targetId: serviceId } : {}), metadata: { reason } })).catch(() => undefined);
  throw new DomainError(401, "INVALID_CLIENT", "Client authentication failed");
};

/**
 * OAuth 2.0 client_credentials with private_key_jwt (RFC 6749 §4.4, 7521, 7523). The assertion is signed by the SERVICE's private key
 * (never stored here); it is valid ≤ 60 s, for this endpoint only, once (`jti`). Returns an opaque access token (only its hash is kept).
 */
export async function issueToken(input: { grantType: string; assertionType: string; assertion: string; scope?: string }, now = new Date()) {
  if (input.grantType !== "client_credentials" || input.assertionType !== ASSERTION_TYPE) return refuse("unsupported_grant");
  let claims: { iss?: string; jti?: string; exp?: number; iat?: number };
  let kid: string | undefined;
  try {
    claims = decodeJwt(input.assertion);
    kid = JSON.parse(Buffer.from(input.assertion.split(".")[0] ?? "", "base64url").toString()).kid;
  } catch {
    return refuse("malformed");
  }
  if (!claims.iss || !kid || !claims.jti || claims.jti.length > 128 || !claims.exp || !claims.iat) return refuse("missing_claims");
  const service = await prisma.serviceIdentity.findUnique({ where: { id: claims.iss } });
  if (!service) return refuse("unknown_service");
  if (service.status !== "ACTIVE") return refuse("service_not_active", service.id);
  if (service.environment !== serviceAuthEnvironment()) return refuse("wrong_environment", service.id);
  const credential = await prisma.serviceCredential.findUnique({ where: { serviceId_kid: { serviceId: service.id, kid } } });
  if (!credential || credential.revokedAt || credential.notBefore > now || credential.expiresAt <= now) return refuse("credential_unavailable", service.id);
  if (claims.exp - claims.iat > ASSERTION_MAX_SECONDS) return refuse("assertion_too_long", service.id);
  try {
    const key = await importJWK(credential.publicJwk as JWK, credential.alg);
    await jwtVerify(input.assertion, key, { issuer: service.id, subject: service.id, audience: audienceOf(), algorithms: [credential.alg], clockTolerance: CLOCK_SKEW_SECONDS, currentDate: now });
  } catch {
    return refuse("invalid_assertion", service.id);
  }
  try {
    await prisma.serviceAssertionJti.create({ data: { serviceId: service.id, jti: claims.jti, expiresAt: new Date((claims.exp + CLOCK_SKEW_SECONDS) * 1000) } });
  } catch {
    return refuse("replay", service.id);
  }
  const requested = (input.scope ?? "").split(/\s+/).filter(Boolean);
  if (requested.some((scope) => !isServiceScope(scope))) return refuse("unknown_scope", service.id);
  const scopes = (requested.length ? requested : service.maxScopes).filter((scope) => service.maxScopes.includes(scope));
  if (requested.length && scopes.length !== requested.length) return refuse("scope_above_ceiling", service.id);
  const token = `svc_${randomBytes(32).toString("hex")}`;
  const expiresAt = new Date(now.getTime() + TOKEN_TTL_SECONDS * 1000);
  await transaction(async (tx) => {
    await tx.serviceAccessToken.create({ data: { serviceId: service.id, tokenHash: sha256(token), scopes, expiresAt } });
    await tx.serviceCredential.update({ where: { id: credential.id }, data: { lastUsedAt: now } });
    await auditRepository.append(tx, { action: "service.token.issue", targetType: "service", targetId: service.id, metadata: { serviceSlug: service.slug, kid, scopes } });
  });
  return { access_token: token, token_type: "Bearer" as const, expires_in: TOKEN_TTL_SECONDS, scope: scopes.join(" ") };
}
