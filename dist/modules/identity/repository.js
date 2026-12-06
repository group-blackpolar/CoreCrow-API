import { prisma } from "../../lib/database.js";
import { randomUUID } from "node:crypto";
export const publicUser = {
    id: true,
    email: true,
    name: true,
    role: true,
    status: true,
    emailVerified: true,
    passwordChangeRequired: true,
    termsAcceptedAt: true,
    termsVersion: true,
    createdByOrganizationId: true,
    createdAt: true,
};
export const identities = {
    /** Display identity of several people at once (name, email). */
    summaries(tx, ids) {
        return tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } });
    },
    get(id) {
        return prisma.user.findUnique({ where: { id }, select: publicUser });
    },
    getIn(tx, id) {
        return tx.user.findUnique({ where: { id }, select: publicUser });
    },
    list(limit = 50) {
        return prisma.user.findMany({
            select: publicUser,
            orderBy: { createdAt: "desc" },
            take: limit,
        });
    },
    create(tx, data, password) {
        const id = randomUUID();
        return tx.user.create({
            data: {
                id,
                ...data,
                accounts: {
                    create: { accountId: id, providerId: "credential", password },
                },
            },
            select: publicUser,
        });
    },
    async update(tx, id, data) {
        if (data.role)
            await tx.session.deleteMany({ where: { userId: id } });
        return tx.user.update({ where: { id }, data, select: publicUser });
    },
    acceptTerms(tx, id, version, acceptedAt) {
        return tx.user.update({
            where: { id },
            data: { termsVersion: version, termsAcceptedAt: acceptedAt },
            select: publicUser,
        });
    },
    delete(tx, id) {
        return tx.user.delete({ where: { id }, select: publicUser });
    },
};
