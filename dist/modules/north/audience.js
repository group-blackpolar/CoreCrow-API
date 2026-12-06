import { isNorthCapability } from "../authorization/policy.js";
import { hasNorthCapability } from "../authorization/north-capabilities.js";
import { tenantAccess } from "../authorization/tenant-access.js";
export async function northPanelAudienceAllows(tx, userId, panel, categoryId) {
    const membership = await tx.membership.findUnique({
        where: { organizationId_userId: { organizationId: panel.organizationId, userId } },
    });
    if (!membership)
        return false;
    await tenantAccess.admit(tx, panel.organizationId, userId);
    if (panel.audienceType === "ALL_MEMBERS")
        return true;
    if (panel.audienceType === "ROLES")
        return panel.audienceRoles.some((item) => item.role === membership.role);
    if (panel.audienceType === "SPECIFIC_USERS")
        return panel.audienceMemberships.some((item) => item.membershipId === membership.id);
    if (panel.audienceType === "GROUPS") {
        const groupIds = panel.audienceGroups.map((item) => item.groupId);
        return Boolean(groupIds.length && await tx.organizationGroupMember.findFirst({
            where: { organizationId: panel.organizationId, membershipId: membership.id, groupId: { in: groupIds } },
        }));
    }
    const target = {
        organizationId: panel.organizationId,
        scope: "PANEL",
        categoryId,
        subcategoryId: panel.subcategoryId,
        panelId: panel.id,
    };
    for (const item of panel.audiencePermissions)
        if (isNorthCapability(item.capability) && await hasNorthCapability(tx, userId, item.capability, target))
            return true;
    return false;
}
