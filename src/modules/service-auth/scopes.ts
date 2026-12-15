/**
 * ADR 034. Capabilities a service may hold, as a registry in code (like authorization/policy.ts): adding one needs code and review,
 * never configuration. There is no wildcard, no administrative scope and nothing is granted by default. Document, member,
 * permission and security management is NOT reachable by services at all (those routes do not opt in).
 */
export const serviceScopes = [
  "session:create",
  "session:validate",
  "session:revoke",
  "consents:self:read",
  "consents:self:write",
  /** ADR 035: the person's own incident records, evidence, simulated alerts and questionnaire; reading the support directory. */
  "records:self:read",
  "records:self:write",
  /** ADR 035: the only two management capabilities a service may carry. The person's own permission is still required. */
  "support:manage",
  "research:summary:read",
  /** ADR 036: create a passwordless, device-bound pilot participant in a granted organization (public sign-up through the service). */
  "participants:register",
  /** Lets the service state the person's network address (rate limits and organization network rules). Audited. */
  "client-ip:assert",
] as const;
export type ServiceScope = (typeof serviceScopes)[number];
export const isServiceScope = (value: string): value is ServiceScope => (serviceScopes as readonly string[]).includes(value);

export const serviceAuthEnabled = () => process.env.SERVICE_AUTH_ENABLED === "true";
/** local | staging | production; a service registered for another environment is refused. */
export const serviceAuthEnvironment = () => process.env.SERVICE_AUTH_ENV ?? "local";
export const TOKEN_TTL_SECONDS = 600;
export const ASSERTION_MAX_SECONDS = 60;
export const CLOCK_SKEW_SECONDS = 30;
export const MAX_HANDLES_PER_PERSON = 5;
export const audienceOf = () => process.env.SERVICE_AUTH_AUDIENCE ?? `${(process.env.BETTER_AUTH_URL ?? "http://localhost:4000").replace(/\/$/, "")}/v1/service/token`;
