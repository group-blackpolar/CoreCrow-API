import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from "fastify";
import { createHash } from "node:crypto";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { error } from "./schemas.js";
import { principal } from "../modules/security/session.js";
import { DomainError } from "../shared/errors.js";
import { networkOf } from "../modules/security-access/device.js";
import { withRequestContext, type Inspection } from "../shared/request-context.js";
import { inspectionFor } from "../modules/authorization/inspection.js";
import type { ServiceScope } from "../modules/service-auth/scopes.js";
import { serviceContextOf } from "../modules/service-auth/context.js";
/**
 * Rate-limit bucket for routes people use in bulk from a shared network (a whole class taking an exam behind one NAT): the signed session cookie when it has the
 * shape of a session, otherwise the IP. A forged cookie only buys a fresh bucket on routes that then answer 401, never access.
 */
export function sessionBucket(request: { headers: { cookie?: string; authorization?: string; "x-delegated-session"?: string | string[] }; ip: string }) {
  // ADR 034: a delegated person is counted by their handle, not by the shared address of the service that relays them.
  const handle = request.headers["x-delegated-session"];
  // Only on the service channel (a forged handle then answers 401): a browser cannot buy fresh buckets with the header.
  if (request.headers.authorization?.startsWith("Bearer svc_") && typeof handle === "string" && /^p1ds_[A-Za-z0-9_-]{43}$/.test(handle)) return `h:${createHash("sha256").update(handle).digest("hex").slice(0, 32)}`;
  const found = /(?:^|;\s*)(?:__Secure-)?[A-Za-z0-9._-]*session_token=([A-Za-z0-9%._~+/=-]{20,512})(?:;|$)/.exec(request.headers.cookie ?? "");
  return found ? `s:${createHash("sha256").update(found[1]!).digest("hex").slice(0, 32)}` : `ip:${request.ip}`;
}
const json = (schema: z.ZodTypeAny) =>
  zodToJsonSchema(schema, { target: "openApi3", $refStrategy: "none" });
/** Aborts when the connection closes before an answer was sent: the caller navigated away or replaced the request. */
export function callerGone(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const check = () => { if (!reply.raw.writableEnded) controller.abort(); };
  if (reply.raw.destroyed) check();
  else reply.raw.once("close", check);
  return controller.signal;
}

export function contract<
  B extends z.ZodTypeAny = z.ZodUndefined,
  P extends z.ZodTypeAny = z.ZodUndefined,
  Q extends z.ZodTypeAny = z.ZodUndefined,
>(
  app: FastifyInstance,
  options: {
    method: HTTPMethods;
    url: string;
    tag: string;
    summary: string;
    body?: B;
    params?: P;
    query?: Q;
    response: z.ZodTypeAny;
    status?: number;
    public?: boolean;
    security?: Array<Record<string, never[]>>;
    rateLimit?: number;
    /** Count the rate limit per session instead of per IP (see sessionBucket). */
    perSession?: boolean;
    /** ADR 034: opt in to the service channel with this capability. Without it a service token is refused (403) on this route. */
    service?: { scope: ServiceScope };
    idempotency?: boolean;
    headers?: {
      properties: Record<string, { type: "string"; description?: string; pattern?: string }>;
      required?: string[];
    };
    run: (input: {
      body: z.infer<B>;
      params: z.infer<P>;
      query: z.infer<Q>;
      user: Awaited<ReturnType<typeof principal>>;
      request: FastifyRequest;
      reply: FastifyReply;
    }) => Promise<unknown>;
  },
) {
  app.route({
    method: options.method,
    url: options.url,
    config: {
      // Service routes are always counted per person: without this they would share one bucket for the whole BFF address (CR-10).
      ...(options.rateLimit || options.service ? { rateLimit: { max: options.rateLimit ?? 100, timeWindow: "1 minute", ...(options.perSession || options.service ? { keyGenerator: sessionBucket } : {}) } } : {}),
      ...(options.service ? { service: options.service } : {}),
    },
    schema: {
      tags: [options.tag],
      summary: options.summary,
      security: options.security ?? (options.public ? [] : options.service ? [{ sessionCookie: [] }, { serviceToken: [], delegatedSession: [] }] : [{ sessionCookie: [] }]),
      ...(options.idempotency || options.headers
        ? {
            headers: {
              type: "object",
              required: [
                ...(options.idempotency ? ["idempotency-key"] : []),
                ...(options.headers?.required ?? []),
              ],
              properties: {
                ...(options.idempotency ? { "idempotency-key": {
                  type: "string",
                  pattern: "^[A-Za-z0-9_-]{16,128}$",
                } } : {}),
                ...(options.headers?.properties ?? {}),
              },
              additionalProperties: true,
            },
          }
        : {}),
      ...(options.body ? { body: json(options.body) } : {}),
      ...(options.params ? { params: json(options.params) } : {}),
      ...(options.query ? { querystring: json(options.query) } : {}),
      response: {
        [options.status ?? 200]: json(options.response),
        "4xx": json(error),
        "5xx": json(error),
      },
    },
    handler: async (request, reply) => {
      const principalUser = options.public ? undefined : await principal(request);
      // X-Platform-Inspect: <organizationId>. Validated on every request, GET only.
      const inspection: Inspection | undefined = principalUser
        ? await inspectionFor(request, principalUser)
        : undefined;
      // X-Platform-Reason: why a platform operator writes to a tenant (ADR-0002). Only used when the actor has no membership.
      const reasonHeader = request.headers["x-platform-reason"];
      const operator = {
        mutating: !["GET", "HEAD", "OPTIONS"].includes(request.method),
        ...(typeof reasonHeader === "string" && reasonHeader.trim() ? { reason: reasonHeader.trim().slice(0, 500) } : {}),
      };
      // ADR 034: a service that holds `client-ip:assert` may state the person's address; otherwise the transport address stands.
      const serviceContext = serviceContextOf(request);
      const network = networkOf(request);
      if (serviceContext?.clientIp) network.ip = serviceContext.clientIp;
      return withRequestContext(request.id, async () => {
        const user = principalUser;
        const value = await options.run({
          body: options.body?.parse(request.body),
          params: options.params?.parse(request.params),
          query: options.query?.parse(request.query),
          user: user!,
          request,
          reply,
        });
        // Project responses to the contract; never expose internal hashes or persistence fields.
        const parsed = options.response.safeParse(
          JSON.parse(JSON.stringify(value ?? null, (_key, item) =>
            typeof item === "bigint" ? Number(item) : item,
          )),
        );
        if (!parsed.success)
          throw new DomainError(
            500,
            "RESPONSE_CONTRACT_ERROR",
            "The response could not be completed",
          );
        return reply.code(options.status ?? 200).send(parsed.data);
      }, inspection, network, operator, serviceContext ? { serviceId: serviceContext.serviceId, serviceSlug: serviceContext.serviceSlug } : undefined);
    },
  });
}
