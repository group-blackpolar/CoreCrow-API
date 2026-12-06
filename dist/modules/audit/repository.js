import { prisma } from "../../lib/database.js";
import { currentRequestId } from "../../shared/request-context.js";
export const auditRepository = {
    append(tx, event) {
        return tx.auditLog.create({ data: { ...event, requestId: event.requestId ?? currentRequestId() } });
    },
    list(organizationId, limit, before) {
        return prisma.auditLog.findMany({
            where: {
                organizationId,
                ...(before ? { createdAt: { lt: before } } : {}),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit,
        });
    },
    globalList(tx, query) {
        const createdAt = query.from || query.to
            ? {
                ...(query.from ? { gte: query.from } : {}),
                ...(query.to ? { lte: query.to } : {}),
            }
            : undefined;
        // One extra row is fetched so the caller can compute a real nextCursor.
        return tx.auditLog.findMany({
            where: {
                ...(query.action ? { action: query.action } : {}),
                ...(query.actorId ? { actorId: query.actorId } : {}),
                ...(query.targetType ? { targetType: query.targetType } : {}),
                ...(query.targetId ? { targetId: query.targetId } : {}),
                ...(createdAt ? { createdAt } : {}),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: query.limit + 1,
            ...(query.cursor ? { skip: 1, cursor: { id: query.cursor } } : {}),
            select: {
                id: true,
                actorId: true,
                organizationId: true,
                action: true,
                targetType: true,
                targetId: true,
                requestId: true,
                metadata: true,
                createdAt: true,
            },
        });
    },
};
