import { Prisma } from "../../../lib/database.js";
const schemaVersionInclude = {
    fields: { orderBy: { ordinal: "asc" } },
};
export const northDataRepository = {
    organization(tx, organizationId) {
        return tx.organization.findUnique({ where: { id: organizationId } });
    },
    membership(tx, organizationId, userId) {
        return tx.membership.findUnique({
            where: { organizationId_userId: { organizationId, userId } },
            include: {
                user: { select: { status: true } },
                groupMemberships: { select: { groupId: true } },
            },
        });
    },
    ownerMemberships(tx, organizationId) {
        return tx.membership.findMany({
            where: { organizationId, role: "OWNER", user: { status: "ACTIVE" } },
            include: {
                user: { select: { status: true } },
                groupMemberships: { select: { groupId: true } },
            },
        });
    },
    async organizationCapabilityGrants(tx, membership, capability) {
        const [role, group, direct] = await Promise.all([
            tx.northRoleGrant.count({
                where: { organizationId: membership.organizationId, role: membership.role, capability, scope: "ORGANIZATION" },
            }),
            tx.northGroupGrant.count({
                where: {
                    organizationId: membership.organizationId,
                    capability,
                    scope: "ORGANIZATION",
                    group: { memberships: { some: { membershipId: membership.id } } },
                },
            }),
            tx.northMembershipGrant.count({
                where: { organizationId: membership.organizationId, membershipId: membership.id, capability, scope: "ORGANIZATION" },
            }),
        ]);
        return role + group + direct > 0;
    },
    datasets(tx, organizationId) {
        return tx.northDataset.findMany({
            where: { organizationId },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            take: 100,
        });
    },
    dataset(tx, organizationId, datasetId) {
        return tx.northDataset.findFirst({
            where: { id: datasetId, organizationId },
            include: { currentSchemaVersion: { include: schemaVersionInclude } },
        });
    },
    datasetBySlug(tx, organizationId, slug) {
        return tx.northDataset.findUnique({ where: { organizationId_slug: { organizationId, slug } } });
    },
    createDataset(tx, input) {
        return tx.northDataset.create({
            data: {
                ...input,
                description: input.description === null ? Prisma.DbNull : input.description,
            },
        });
    },
    updateDataset(tx, datasetId, input) {
        return tx.northDataset.update({
            where: { id: datasetId },
            data: {
                ...input,
                ...(input.description === null ? { description: Prisma.DbNull } : {}),
            },
        });
    },
    fields(tx, organizationId, datasetId) {
        return tx.northDatasetField.findMany({
            where: { organizationId, datasetId },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
    },
    fieldsByIds(tx, organizationId, datasetId, ids) {
        return tx.northDatasetField.findMany({ where: { organizationId, datasetId, id: { in: ids } } });
    },
    field(tx, organizationId, datasetId, fieldId) {
        return tx.northDatasetField.findFirst({ where: { id: fieldId, datasetId, organizationId } });
    },
    createField(tx, input) {
        return tx.northDatasetField.create({
            data: {
                ...input,
                description: input.description === null ? Prisma.DbNull : input.description,
            },
        });
    },
    updateField(tx, fieldId, input) {
        return tx.northDatasetField.update({
            where: { id: fieldId },
            data: {
                ...input,
                ...(input.description === null ? { description: Prisma.DbNull } : {}),
            },
        });
    },
    nextSchemaVersion(tx, datasetId) {
        return tx.northDatasetSchemaVersion.aggregate({ where: { datasetId }, _max: { version: true } });
    },
    async createSchemaVersion(tx, input) {
        const schema = await tx.northDatasetSchemaVersion.create({
            data: {
                organizationId: input.organizationId,
                datasetId: input.datasetId,
                version: input.version,
                createdBy: input.createdBy,
            },
        });
        await tx.northDatasetSchemaVersionField.createMany({
            data: input.fields.map((field) => ({
                organizationId: input.organizationId,
                datasetId: input.datasetId,
                schemaVersionId: schema.id,
                ...field,
            })),
        });
        return tx.northDatasetSchemaVersion.findUniqueOrThrow({
            where: { id: schema.id },
            include: schemaVersionInclude,
        });
    },
    pointCurrentSchema(tx, datasetId, schemaVersionId) {
        return tx.northDataset.update({ where: { id: datasetId }, data: { currentSchemaVersionId: schemaVersionId } });
    },
    schemaVersions(tx, organizationId, datasetId) {
        return tx.northDatasetSchemaVersion.findMany({
            where: { organizationId, datasetId },
            include: schemaVersionInclude,
            orderBy: { version: "desc" },
        });
    },
    schemaVersion(tx, organizationId, datasetId, schemaVersionId) {
        return tx.northDatasetSchemaVersion.findFirst({
            where: { id: schemaVersionId, organizationId, datasetId },
            include: schemaVersionInclude,
        });
    },
    aclRules(tx, organizationId, datasetId) {
        return tx.northDatasetAcl.findMany({
            where: { organizationId, datasetId },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
    },
    aclRule(tx, organizationId, datasetId, aclId) {
        return tx.northDatasetAcl.findFirst({ where: { id: aclId, organizationId, datasetId } });
    },
    createAclRule(tx, input) {
        return tx.northDatasetAcl.create({ data: input });
    },
    deleteAclRule(tx, aclId) {
        return tx.northDatasetAcl.delete({ where: { id: aclId } });
    },
    membershipPrincipal(tx, organizationId, membershipId) {
        return tx.membership.findFirst({ where: { id: membershipId, organizationId }, select: { id: true } });
    },
    groupPrincipal(tx, organizationId, groupId) {
        return tx.organizationGroup.findFirst({ where: { id: groupId, organizationId }, select: { id: true } });
    },
};
