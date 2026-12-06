import { tenantRepository } from "../tenancy/repository.js";
import { tenantAccess } from "./tenant-access.js";
import { effectivePermissions, isSecurityPermission } from "./policy.js";
import { fail } from "../../shared/errors.js";
import { authorizationRepository } from "./repository.js";
import { currentInspection } from "../../shared/request-context.js";
import { inspectionPermissions } from "./inspection.js";
export async function resolvePermissions(tx, userId, organizationId) {
    const member = await tenantAccess.member(tx, organizationId, userId);
    if (!member) {
        const inspection = currentInspection();
        if (inspection?.userId === userId && inspection.organizationId === organizationId)
            return {
                member: { id: "platform-inspection", organizationId, userId, role: "VIEWER", createdAt: new Date(0) },
                permissions: inspectionPermissions,
                inspection: true,
            };
        fail(404, "NOT_FOUND", "Organization not found");
    }
    const [groupGrants, directGrants] = await Promise.all([
        authorizationRepository.groupGrants(tx, organizationId, member.id),
        authorizationRepository.directGrants(tx, organizationId, member.id),
    ]);
    return {
        inspection: false,
        member,
        permissions: effectivePermissions(member.role, groupGrants.map((grant) => grant.permission), directGrants.map((grant) => grant.permission)),
    };
}
export async function authorize(tx, userId, organizationId, permission) {
    const resolved = await resolvePermissions(tx, userId, organizationId);
    const organization = await tenantRepository.organization(tx, organizationId);
    if (!organization)
        fail(404, "NOT_FOUND", "Organization not found");
    // Platform inspection may read suspended or archived organizations; it can never write.
    tenantAccess.requireOperable(organization, permission, resolved.inspection);
    if (!resolved.permissions.includes(permission))
        fail(403, "FORBIDDEN", "Permission denied");
    return resolved.member;
}
/** Handing out a security.* permission requires holding it (an ADMIN without it cannot give it to anyone, themselves included). */
export async function assertHoldsSecurity(tx, userId, organizationId, requested) {
    const wanted = requested.filter(isSecurityPermission);
    if (!wanted.length)
        return;
    const held = await resolvePermissions(tx, userId, organizationId);
    if (wanted.some((permission) => !held.permissions.includes(permission)))
        fail(403, "PRIVILEGE_ESCALATION", "You cannot hand out a permission you do not hold");
}
