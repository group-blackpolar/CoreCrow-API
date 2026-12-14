import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { DomainError, fail } from "../../shared/errors.js";
import { transaction } from "../../shared/transaction.js";
import { auditRepository } from "../audit/repository.js";
import { groupsRepository } from "../authorization/groups-repository.js";
import { identities } from "../identity/repository.js";
import { authenticateService } from "./authenticate.js";
import { hit } from "./limiter.js";
import { openDelegatedSession } from "./sessions.js";
import { organizationDomain } from "../tenancy/invitation-service.js";
import { tenantRepository } from "../tenancy/repository.js";

/**
 * ADR 036. Public sign-up for the Project-1D pilot: a name, a self-declared role and two optional research attributes. The account
 * has no credential; it lives as long as the device keeps its delegated session. It joins the organization as MEMBER in the
 * provisioned "participante" group (no extra permissions) and still needs its own consent before creating records (ADR 035).
 */
export const participantRoles = ["estudiante", "administrativo", "profesor", "otro"] as const;
export const ageRanges = ["18-24", "25-34", "35-44", "45+"] as const;
export const genders = ["mujer", "hombre", "otro", "prefiero-no-decir"] as const;
export const PARTICIPANT_GROUP = "participante";
/** Sliding 90 days of inactivity, never beyond 180 days: long enough for the pilot, and the account is lost with the device anyway. */
export const PARTICIPANT_IDLE_SECONDS = 90 * 86_400;
export const PARTICIPANT_ABSOLUTE_SECONDS = 180 * 86_400;

export type ParticipantInput = {
  name: string;
  role: (typeof participantRoles)[number];
  ageRange?: (typeof ageRanges)[number] | undefined;
  gender?: (typeof genders)[number] | undefined;
  clientIp?: string | undefined;
};

export async function registerParticipant(request: FastifyRequest, organizationId: string, input: ParticipantInput) {
  const { service, context } = await authenticateService(request, "participants:register");
  if (input.clientIp && !context.scopes.includes("client-ip:assert")) fail(403, "SCOPE_DENIED", "The service token may not assert client addresses");
  if (input.clientIp && !isIP(input.clientIp)) fail(400, "INVALID_CLIENT_IP", "clientIp must be an IP address");
  const ip = input.clientIp ?? request.ip;
  // Public, unauthenticated sign-up: bounded per address and per service so a script cannot flood the pilot with accounts. A whole
  // conference room shares one NAT address, so the per-address limits allow a room, not just a person.
  if (!hit(`register:ip:${service.id}:${ip}`, 40, 600_000) || !hit(`register:ip-day:${service.id}:${ip}`, 300, 86_400_000) || !hit(`register:service:${service.id}`, 600, 3_600_000))
    throw new DomainError(429, "RATE_LIMITED", "Too many sign-ups from this network; try again later");
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!name) fail(400, "VALIDATION_ERROR", "A name is required");

  return transaction(async (tx) => {
    const organization = await tenantRepository.organization(tx, organizationId);
    if (!organization || organization.status !== "ACTIVE") fail(404, "NOT_FOUND", "Organization not found");
    const group = await groupsRepository.named(tx, organizationId, PARTICIPANT_GROUP);
    if (!group) fail(409, "PARTICIPANT_GROUP_MISSING", "The organization has no participant group");
    // Login alias only (no mailbox, never used to sign in): random so it reveals nothing about the person.
    const email = `participante-${randomBytes(8).toString("hex")}@${organizationDomain(organization.slug)}`;
    const user = await identities.createPasswordless(tx, { email, name, createdByOrganizationId: organizationId });
    const membership = await tenantRepository.addMember(tx, organizationId, user.id, "MEMBER");
    await tenantRepository.addInvitationGrants(tx, organizationId, membership.id, [group.id], []);
    await tx.participantProfile.create({ data: { organizationId, userId: user.id, role: input.role, ageRange: input.ageRange ?? null, gender: input.gender ?? null } });
    const session = await openDelegatedSession(tx, { serviceId: service.id, userId: user.id, idleSeconds: PARTICIPANT_IDLE_SECONDS, absoluteSeconds: PARTICIPANT_ABSOLUTE_SECONDS, ...(input.clientIp ? { clientIp: input.clientIp } : {}) });
    // Identifiers only: the name and the declared attributes stay out of the audit trail.
    await auditRepository.append(tx, { actorId: user.id, organizationId, action: "records.participant.register", targetType: "membership", targetId: membership.id, metadata: { serviceId: service.id, serviceSlug: service.slug } });
    return { ...session, user: { id: user.id, email: user.email, name: user.name } };
  });
}
