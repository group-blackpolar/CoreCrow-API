import { prisma } from "../../lib/database.js";
import type { Transaction } from "../../shared/transaction.js";
import type { Prisma } from "../../lib/database.js";
import { currentRequestId, currentService } from "../../shared/request-context.js";
export const auditRepository = {
  append(
    tx: Transaction,
    event: {
      actorId?: string;
      organizationId?: string;
      action: string;
      targetType?: string;
      targetId?: string;
      requestId?: string;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    // ADR 034: anything done through the service channel records which service acted (the person stays `actorId`).
    const service = currentService();
    const metadata = service ? { ...((event.metadata ?? {}) as Prisma.JsonObject), serviceId: service.serviceId, serviceSlug: service.serviceSlug, delegated: true } : event.metadata;
    return tx.auditLog.create({ data: { ...event, ...(metadata ? { metadata } : {}), requestId: event.requestId ?? currentRequestId() } });
  },
  list(organizationId: string, limit: number, before?: Date) {
    return prisma.auditLog.findMany({
      where: {
        organizationId,
        ...(before ? { createdAt: { lt: before } } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    });
  },
  globalList(
    tx: Transaction,
    query: {
      limit: number;
      cursor?: string;
      action?: string;
      actorId?: string;
      targetType?: string;
      targetId?: string;
      from?: Date;
      to?: Date;
    },
  ) {
    const createdAt =
      query.from || query.to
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
