import type { FastifyRequest } from "fastify";

/** Who is calling when a request came through the service channel. Set by `delegatedPrincipal`, read by audit and network context. */
export type ServiceContext = Readonly<{ serviceId: string; serviceSlug: string; scopes: readonly string[]; clientIp?: string }>;
const byRequest = new WeakMap<FastifyRequest, ServiceContext>();
export const setServiceContext = (request: FastifyRequest, context: ServiceContext) => void byRequest.set(request, context);
export const serviceContextOf = (request: FastifyRequest) => byRequest.get(request);
