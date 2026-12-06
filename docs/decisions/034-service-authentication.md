# 034 — Service authentication and delegated sessions

Status: **Proposed** (implemented in this PR phases P1–P5; behind `SERVICE_AUTH_ENABLED`, default off; not deployed). Approved in principle by the product owner 2026-12-06 (alternative E, delegated sessions created by CoreCrow, caps 12 h absolute / 30 min idle for participants).
Numbering: last on `main` is `032`; `033` is PR #69 (`feat/consents`, this PR is stacked on it); `034` was free on every remote branch when filed. Re-verify against the merge order.

## Context
CoreCrow authenticates people (Better Auth: cookie sessions in PostgreSQL) and read-only user-owned API keys. It has no identity for *services*. A server-side application (a BFF such as Project-1D) therefore cannot sign people in or out, nor act for them, without its origin being added to `TRUSTED_ORIGINS`, which is a browser-trust list: it cannot authenticate a server (an `Origin` header is not an identity) and widening it widens CORS/CSRF trust for every product.
Measured facts (CoreCrow @ `bf38e84`, Better Auth 1.7.23): sign-in and sign-out through `/v1/auth/*` require a trusted `Origin` even without a cookie; reads with a cookie do not; sessions slide (`expiresAt = now + 7 d` on use) with **no absolute cap**; Better Auth's `originCheckMiddleware`/`validateFormCsrf` return early when there is no `Request` (`auth.api.*` server calls), and its rate limiter is not applied to those calls; the installed Better Auth has no OAuth/OIDC authorization-server or API-key plugin.

## Decision
Add an additive, generic `service-auth` module, behind `SERVICE_AUTH_ENABLED` (default off):
1. **Service identity**: `ServiceIdentity` (id, slug, `environment`, status ACTIVE/SUSPENDED/REVOKED, `maxScopes`), `ServiceCredential` (public JWK + `kid`, `notBefore`, `expiresAt`, `revokedAt`; **no private key ever stored**), `ServiceOrganizationGrant` (service × organization × scopes). No scope or organization by default; no global scope exists.
2. **Service authentication**: OAuth 2.0 Client Credentials with `private_key_jwt` (RFC 6749 §4.4, 7521, 7523, 8725) at `POST /v1/service/token`, verified with `jose`; `alg` ∈ {ES256, EdDSA}; assertion ≤ 60 s, `aud` = exact endpoint, `iss=sub`=service id, unique `jti` (UNIQUE(service, jti)); service `environment` must equal `SERVICE_AUTH_ENV`. Returns an **opaque** access token (SHA-256 hashed in PostgreSQL, 10 min). Optional later hardening: bind token to a client certificate (`cnf`, RFC 8705).
3. **Scopes** are a code registry (like `policy.ts`): `session:create`, `session:validate`, `session:revoke`, `consents:self:read`, `consents:self:write`, `client-ip:assert`. Routes opt in with `contract({ service: { scope } })`; **everything else keeps rejecting service tokens** (default-deny). No route that manages documents, members, permissions or security accepts a service.
4. **Delegation**: `DelegatedSession` — created by CoreCrow only after authenticating the person through the service channel (`auth.api.signInEmail` server API, no `Request`, plus `admitSession`), bound to one service, with opaque hashed `handle`, absolute and idle expiries enforced by CoreCrow, revocable. The Better Auth token never leaves CoreCrow. A call needs the service token **and** the handle; the effective authority is the **intersection** of service scope ∩ organization grant ∩ live user session ∩ active membership ∩ effective permissions ∩ resource policy. A service cannot name a user.
5. **Rate limits** for the service channel are CoreCrow's own (Better Auth's limiter is bypassed by `auth.api`): per service, per (service, hash(email)), per (service, asserted client IP), per handle/user/organization, plus the existing global IP limiter. Client IP is accepted only as an authenticated assertion (scope `client-ip:assert`, `net.isIP`, audited); `X-Forwarded-For` is trusted only from `TRUST_PROXY` hops, never from the service.
6. **Audit**: `service.token.issue|denied`, `service.session.create|revoke|revoke.failed`, and domain events with `metadata.serviceId`/`delegated`. No keys, assertions, tokens, handles, cookies or passwords. Append-only preserved (rows only).

## Not changed
Better Auth config and behavior, `TRUSTED_ORIGINS` semantics, CORS/CSRF hooks, existing sessions, API keys, desktop bearer, roles/permissions, tenant isolation, current contracts. North and other products migrate only if and when they choose.

## Alternatives rejected
API keys (person credentials, shared secret); HMAC+nonce (own protocol, shared secrets at rest); per-request asymmetric JWT (no immediate revocation); client secret (shared secret); mTLS alone (no scope/delegation model, PKI burden for SaaS/self-hosted); adding the BFF origin to `TRUSTED_ORIGINS` (browser trust ≠ server identity; allowed only in isolated local environments with the exact origin and synthetic data); Option C (browser talks to CoreCrow directly).

## Consequences
+ Immediate revocation, rotation, per-organization least privilege, one reusable mechanism for North, Ermine, Arctic Fox, Snowy Owl, CoreCrow AI and authorized integrations.
+ Removes B1: no browser origin needed for server-to-server login/logout.
− New attack surface (token endpoint, delegated sessions) and one direct dependency (`jose`, already in the lockfile).
− A compromised BFF can still capture passwords typed in its own login form (mitigation path: CoreCrow-hosted login/MFA).

## Implementation notes (as built)
- Module `src/modules/service-auth` (scopes, token, authenticate, sessions, admin, retention, limiter); routes `src/routes/service-auth.ts`: `POST /v1/service/token`, `POST /v1/service/sessions`, `GET /v1/service/sessions/current`, `POST /v1/service/sessions/revoke`. `contract()` gained `service?: { scope }`; only the five own-consent routes opt in. `principal()` hands `Authorization: Bearer svc_…` to the module; a route that did not opt in answers 403 `SERVICE_NOT_ALLOWED`.
- Migration `20261207120000_service_auth`: 1 enum + 6 tables, additive. `DelegatedSession.sessionId` references the Better Auth `sessions` row with `ON DELETE CASCADE`: revoking, expiring, password reset or suspension of the person's session kills the handle with it.
- Registration is operator-only through `pnpm service:admin` (no HTTP admin API); each action is audited. The service generates and keeps its private key.
- The limiter is per process (in memory). With several API replicas the effective limit is multiplied; move to PostgreSQL/Redis before scaling out.
- `scripts/service-admin.ts` accepts ES256 public keys only; EdDSA is accepted by the verifier and the schema.
- Better Auth is untouched. Its session slides without an absolute cap; the absolute cap lives in `DelegatedSession` and is enforced by this module only.

## Rollout and rollback
Flag off: `/v1/service/*` answer 404 and the `svc_` dispatch is inert. Rollback: flag off, suspend services, then `DROP TABLE` the new tables (header of the migration; verified on a disposable database: apply → rollback leaves 0 objects → re-apply). No existing table is altered.

## Verification
See the PR body: unit, integration (`tests/service-auth.integration.test.ts`), authorization regression, architecture/ownership baselines (edges and the `service-auth:Session` exception justified in the PR), OpenAPI additive-only, migration and rollback on disposable databases.
