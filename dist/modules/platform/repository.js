import { publicUser } from "../identity/repository.js";
const userSearch = (query) => query
    ? {
        OR: [
            { email: { contains: query, mode: "insensitive" } },
            { name: { contains: query, mode: "insensitive" } },
        ],
    }
    : {};
const managedFilter = (managed) => ({ createdByOrganizationId: managed ? { not: null } : null });
export const platformRepository = {
    users(tx, query) {
        return tx.user.findMany({
            where: { ...userSearch(query.q), ...managedFilter(query.organizationManaged) },
            select: { ...publicUser, _count: { select: { memberships: true } } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: query.limit + 1,
            ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        });
    },
    user(tx, id) {
        return tx.user.findUnique({
            where: { id },
            select: {
                ...publicUser,
                memberships: {
                    orderBy: { createdAt: "asc" },
                    take: 100,
                    select: {
                        id: true,
                        role: true,
                        createdAt: true,
                        organization: {
                            select: { id: true, name: true, slug: true, status: true },
                        },
                    },
                },
            },
        });
    },
    organizations(tx, query) {
        return tx.organization.findMany({
            where: query.q
                ? {
                    OR: [
                        { name: { contains: query.q, mode: "insensitive" } },
                        { slug: { contains: query.q, mode: "insensitive" } },
                    ],
                }
                : {},
            select: {
                id: true,
                name: true,
                slug: true,
                status: true,
                createdAt: true,
                updatedAt: true,
                // Required by the declared `s.org` response contract; without it the
                // whole list failed projection with RESPONSE_CONTRACT_ERROR (500).
                homePanelId: true,
                _count: { select: { memberships: true, groups: true } },
                billingProfile: {
                    select: { status: true, currency: true },
                },
                // The administrative list shows the accountable owner without trusting a
                // client-side derivation or issuing one request per organization.
                memberships: {
                    where: { role: "OWNER" },
                    orderBy: { createdAt: "asc" },
                    take: 1,
                    select: {
                        user: { select: { id: true, name: true, email: true } },
                    },
                },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: query.limit + 1,
            ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        });
    },
    organization(tx, id) {
        return tx.organization.findUnique({
            where: { id },
            include: {
                memberships: {
                    orderBy: { createdAt: "asc" },
                    take: 100,
                    select: {
                        id: true,
                        role: true,
                        createdAt: true,
                        user: { select: publicUser },
                    },
                },
                groups: {
                    orderBy: [{ name: "asc" }, { id: "asc" }],
                    take: 100,
                    select: {
                        id: true,
                        organizationId: true,
                        name: true,
                        description: true,
                        createdAt: true,
                        updatedAt: true,
                        _count: { select: { memberships: true, permissionGrants: true } },
                    },
                },
                billingProfile: true,
                _count: { select: { invitations: true } },
            },
        });
    },
    setUserStatus(tx, id, status) {
        return tx.user.update({ where: { id }, data: { status }, select: publicUser });
    },
    revokeSessions(tx, userId) {
        return tx.session.deleteMany({ where: { userId } });
    },
    setOrganizationStatus(tx, id, status) {
        return tx.organization.update({ where: { id }, data: { status } });
    },
    userStatusCounts(tx) {
        return tx.user.groupBy({ by: ["status"], _count: { _all: true } });
    },
    verifiedUserCount(tx) {
        return tx.user.count({ where: { emailVerified: true } });
    },
    usersCreatedSince(tx, since) {
        return tx.user.count({ where: { createdAt: { gte: since } } });
    },
    organizationStatusCounts(tx) {
        return tx.organization.groupBy({ by: ["status"], _count: { _all: true } });
    },
    organizationsCreatedSince(tx, since) {
        return tx.organization.count({ where: { createdAt: { gte: since } } });
    },
    membershipCount(tx) {
        return tx.membership.count();
    },
    activeSessionCount(tx, now) {
        return tx.session.count({ where: { expiresAt: { gt: now } } });
    },
    storageTotals(tx) {
        return tx.organization.aggregate({
            _sum: {
                storageUsedBytes: true,
                storageLimitBytes: true,
                storageReservedBytes: true,
            },
        });
    },
};
