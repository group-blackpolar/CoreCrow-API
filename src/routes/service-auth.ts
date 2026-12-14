import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { contract } from "../contracts/route.js";
import { current, login, revoke } from "../modules/service-auth/sessions.js";
import { issueToken } from "../modules/service-auth/token.js";
import { serviceAuthEnabled } from "../modules/service-auth/scopes.js";
import { ageRanges, genders, participantRoles, registerParticipant } from "../modules/service-auth/participants.js";
import { fail } from "../shared/errors.js";

/**
 * ADR 034 service channel. These routes authenticate the SERVICE (never a browser): no cookies are accepted and none is read, so
 * the browser CSRF/Origin trust is neither used nor weakened. Everything is 404 while SERVICE_AUTH_ENABLED is off.
 */
const tag = "Service authentication";
const serviceSecurity = [{ serviceToken: [] as never[] }];
const delegatedSecurity = [{ serviceToken: [] as never[], delegatedSession: [] as never[] }];
const person = z.object({ id: z.string(), email: z.string(), name: z.string().nullable() });
const date = z.coerce.date().transform((value) => value.toISOString());

export async function serviceAuthRoutes(app: FastifyInstance) {
  contract(app, {
    method: "POST", url: "/service/token", tag, public: true, rateLimit: 60,
    summary: "Exchange a signed client assertion (private_key_jwt) for a short-lived opaque service token (client_credentials)",
    body: z.object({ grant_type: z.string().max(64), client_assertion_type: z.string().max(128), client_assertion: z.string().max(4096), scope: z.string().max(512).optional() }).strict(),
    response: z.object({ access_token: z.string(), token_type: z.literal("Bearer"), expires_in: z.number().int(), scope: z.string() }),
    run: async ({ body }) => {
      if (!serviceAuthEnabled()) fail(404, "NOT_FOUND", "Not found");
      return issueToken({ grantType: body.grant_type, assertionType: body.client_assertion_type, assertion: body.client_assertion, ...(body.scope ? { scope: body.scope } : {}) });
    },
  });
  contract(app, {
    method: "POST", url: "/service/sessions", tag, public: true, security: serviceSecurity, rateLimit: 120, status: 201,
    summary: "Sign a person in through the calling service (scope session:create); returns an opaque delegated handle",
    body: z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128), clientIp: z.string().max(45).optional(), replaces: z.string().max(64).optional() }).strict(),
    response: z.object({ handle: z.string(), user: person, idleExpiresAt: date, absoluteExpiresAt: date }),
    run: ({ body, request }) => login(request, body),
  });
  contract(app, {
    method: "POST", url: "/service/organizations/:organizationId/participants", tag, public: true, security: serviceSecurity, rateLimit: 120, status: 201,
    summary: "ADR 036: public sign-up of a passwordless, device-bound pilot participant (scope participants:register); returns a delegated handle",
    params: z.object({ organizationId: z.string().min(1).max(64) }),
    body: z.object({
      name: z.string().trim().min(1).max(60),
      role: z.enum(participantRoles),
      ageRange: z.enum(ageRanges).optional(),
      gender: z.enum(genders).optional(),
      clientIp: z.string().max(45).optional(),
    }).strict(),
    response: z.object({ handle: z.string(), user: person, idleExpiresAt: date, absoluteExpiresAt: date }),
    run: ({ params, body, request }) => registerParticipant(request, params.organizationId, body),
  });
  contract(app, {
    method: "GET", url: "/service/sessions/current", tag, public: true, security: delegatedSecurity, rateLimit: 600, perSession: true,
    summary: "Validate a delegated session (scope session:validate): the person plus role and effective permissions in each organization granted to this service",
    response: z.object({
      user: person,
      organizations: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string(), role: z.string(), permissions: z.array(z.string()) })),
      idleExpiresAt: date, absoluteExpiresAt: date,
    }),
    run: ({ request }) => current(request),
  });
  contract(app, {
    method: "POST", url: "/service/sessions/revoke", tag, public: true, security: delegatedSecurity, rateLimit: 120, perSession: true,
    summary: "End a delegated session (scope session:revoke); 200 = revoked, 404 = it was not (or no longer) valid",
    response: z.object({ revoked: z.literal(true) }),
    run: ({ request }) => revoke(request),
  });
}
