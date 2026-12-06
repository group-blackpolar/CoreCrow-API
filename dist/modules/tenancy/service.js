import { Prisma } from "../../lib/database.js";
import { assertDatasetOwnerAccess } from "../north/data/authorization.js";
import { transaction } from "../../shared/transaction.js";
import { fail } from "../../shared/errors.js";
import { tenantRepository as repo } from "./repository.js";
import { authorize } from "../authorization/service.js";
import { canManageRole } from "../authorization/policy.js";
import { auditRepository as audit } from "../audit/repository.js";
import { isReservedOrganizationSlug, normalizeOrganizationSlug, } from "./slug.js";
import { bootstrapNorthOrganization } from "../north/service.js";
import { assetConfiguration } from "../../infrastructure/asset-config.js";
import { validateOrganizationIcon } from "./icon.js";
import { assertIconAsset } from "./icon-asset.js";
import { northAssets } from "../north/asset-service.js";
function validSlug(input) {
    const slug = normalizeOrganizationSlug(input);
    if (slug.length < 2)
        fail(400, "ORGANIZATION_SLUG_INVALID", "Organization slug is invalid");
    if (isReservedOrganizationSlug(slug))
        fail(409, "ORGANIZATION_SLUG_RESERVED", "Organization slug is reserved");
    return slug;
}
function slugConflict(error) {
    return (error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002");
}
export const tenants = {
    list: repo.list,
    async create(userId, data) {
        const slug = validSlug(data.slug ?? data.name);
        try {
            return await transaction(async (tx) => {
                const org = await repo.create(tx, userId, {
                    name: data.name,
                    slug,
                    storageLimitBytes: BigInt(assetConfiguration().defaultOrganizationStorageLimitBytes),
                });
                await bootstrapNorthOrganization(tx, org.id);
                await audit.append(tx, {
                    actorId: userId,
                    organizationId: org.id,
                    action: "organization.create",
                    targetType: "organization",
                    targetId: org.id,
                    metadata: { slug },
                });
                return org;
            });
        }
        catch (error) {
            if (slugConflict(error))
                fail(409, "ORGANIZATION_SLUG_TAKEN", "Organization slug is unavailable");
            throw error;
        }
    },
    async resolvePublic(slugInput) {
        const slug = normalizeOrganizationSlug(slugInput);
        const organization = await repo.publicOrganization(slug);
        if (!organization)
            fail(404, "NOT_FOUND", "Organization not found");
        return organization;
    },
    read(userId, organizationId) {
        return transaction(async (tx) => {
            await authorize(tx, userId, organizationId, "organization.read");
            return repo.organization(tx, organizationId);
        });
    },
    async update(userId, organizationId, data) {
        const update = {
            ...(data.name ? { name: data.name } : {}),
            ...(data.slug ? { slug: validSlug(data.slug) } : {}),
            ...(data.description !== undefined ? { description: data.description?.trim() || null } : {}),
            ...(data.brandPrimary !== undefined ? { brandPrimary: data.brandPrimary?.toUpperCase() ?? null } : {}),
            ...(data.brandAccent !== undefined ? { brandAccent: data.brandAccent?.toUpperCase() ?? null } : {}),
            ...(data.iconData !== undefined
                ? { iconData: data.iconData === null ? null : await validateOrganizationIcon(data.iconData) }
                : {}),
            // The last icon written wins: a legacy data URL supersedes the managed asset, and vice versa.
            ...(typeof data.iconData === "string" && data.iconAssetId === undefined ? { iconAssetId: null } : {}),
            ...(data.iconAssetId === null ? { iconAssetId: null } : {}),
        };
        try {
            return await transaction(async (tx) => {
                await authorize(tx, userId, organizationId, "organization.update");
                if (data.iconAssetId) {
                    // Same-tenant, READY, live and readable by the actor; the composite FK enforces the tenant match again in the database.
                    if (!(await northAssets.validateReference(userId, organizationId, data.iconAssetId, tx)))
                        fail(422, "ICON_ASSET_INVALID", "Icon asset is not available");
                    assertIconAsset(await tx.northAsset.findFirst({ where: { id: data.iconAssetId, organizationId } }));
                    update.iconAssetId = data.iconAssetId;
                }
                const current = await repo.organization(tx, organizationId);
                if (!current)
                    fail(404, "NOT_FOUND", "Organization not found");
                if (current.status !== "ACTIVE")
                    fail(409, "ORGANIZATION_INACTIVE", "Organization is not active");
                const org = await repo.update(tx, organizationId, update);
                await audit.append(tx, {
                    actorId: userId,
                    organizationId,
                    action: "organization.update",
                    targetType: "organization",
                    targetId: organizationId,
                    metadata: { fields: Object.keys(update).sort() },
                });
                return org;
            });
        }
        catch (error) {
            if (slugConflict(error))
                fail(409, "ORGANIZATION_SLUG_TAKEN", "Organization slug is unavailable");
            throw error;
        }
    },
    setStatus(userId, organizationId, status) {
        return transaction(async (tx) => {
            const actor = await authorize(tx, userId, organizationId, "organization.update");
            if (actor.role !== "OWNER")
                fail(403, "FORBIDDEN", "Only an owner can change organization lifecycle");
            const current = await repo.organization(tx, organizationId);
            if (!current)
                fail(404, "NOT_FOUND", "Organization not found");
            if (current.status === "SUSPENDED")
                fail(409, "ORGANIZATION_SUSPENDED", "A suspended organization requires platform administration");
            const org = await repo.update(tx, organizationId, { status });
            await audit.append(tx, {
                actorId: userId,
                organizationId,
                action: status === "ARCHIVED" ? "organization.archive" : "organization.restore",
                targetType: "organization",
                targetId: organizationId,
                metadata: { previousStatus: current.status, status },
            });
            return org;
        });
    },
    members(userId, organizationId) {
        return transaction(async (tx) => {
            await authorize(tx, userId, organizationId, "members.read");
            const memberships = await repo.members(tx, organizationId);
            return memberships.map(({ user, ...membership }) => ({
                ...membership,
                email: user.email.trim().toLowerCase(),
                name: user.name,
                status: user.status,
            }));
        });
    },
    changeMember(userId, organizationId, targetUserId, role) {
        return transaction(async (tx) => {
            const actor = await authorize(tx, userId, organizationId, "members.manage");
            const target = await repo.membership(tx, organizationId, targetUserId);
            if (!target)
                fail(404, "NOT_FOUND", "Member not found");
            if (!canManageRole(actor.role, target.role, role))
                fail(403, "FORBIDDEN", "Cannot manage this role");
            if (target.role === "OWNER" &&
                role !== "OWNER" &&
                (await repo.owners(tx, organizationId)) <= 1)
                fail(409, "LAST_OWNER", "An organization must retain an owner");
            // Removing a member also ends what was tied to that membership only: their personal dataset access rules go, and the
            // import history they requested moves to the person removing them (the original requester stays in `requestedBy`).
            let released;
            if (!role) {
                const rules = await tx.northDatasetAcl.findMany({ where: { organizationId, membershipId: target.id }, select: { datasetId: true } });
                await tx.northDatasetAcl.deleteMany({ where: { organizationId, membershipId: target.id } });
                const moved = await tx.northDatasetImportJob.updateMany({ where: { organizationId, requestedMembershipId: target.id }, data: { requestedMembershipId: actor.id } });
                released = { datasetIds: [...new Set(rules.map((rule) => rule.datasetId))], imports: moved.count };
            }
            const result = role
                ? await repo.setRole(tx, target.id, role)
                : await repo.remove(tx, target.id);
            // Never leave a dataset that no organization owner can reach.
            for (const datasetId of released?.datasetIds ?? [])
                await assertDatasetOwnerAccess(tx, organizationId, datasetId);
            await audit.append(tx, {
                actorId: userId,
                organizationId,
                action: role ? "membership.role.update" : "membership.remove",
                targetId: target.id,
                ...(released ? { metadata: { datasetRulesRemoved: released.datasetIds.length, importsReassigned: released.imports } } : {}),
            });
            return result;
        });
    },
};
