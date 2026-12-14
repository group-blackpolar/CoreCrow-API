import { prisma, type Role } from "../../lib/database.js";
import type { Transaction } from "../../shared/transaction.js";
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
} as const;
export const identities = {
  /** Display identity of several people at once (name, email). */
  summaries(tx: Transaction, ids: string[]) {
    return tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } });
  },
  get(id: string) {
    return prisma.user.findUnique({ where: { id }, select: publicUser });
  },
  getIn(tx: Transaction, id: string) {
    return tx.user.findUnique({ where: { id }, select: publicUser });
  },
  list(limit = 50) {
    return prisma.user.findMany({
      select: publicUser,
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },
  create(
    tx: Transaction,
    data: {
      email: string;
      name: string;
      role: Role;
      passwordChangeRequired?: boolean;
      emailVerified?: boolean;
      createdByOrganizationId?: string;
    },
    password: string,
  ) {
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
  /** ADR 036: an organization-created account with NO credential at all; it is reachable only through a delegated service session. */
  createPasswordless(tx: Transaction, data: { email: string; name: string; createdByOrganizationId: string }) {
    return tx.user.create({ data: { id: randomUUID(), ...data, role: "USER", emailVerified: true }, select: publicUser });
  },
  async update(
    tx: Transaction,
    id: string,
    data: { name?: string; role?: Role },
  ) {
    if (data.role) await tx.session.deleteMany({ where: { userId: id } });
    return tx.user.update({ where: { id }, data, select: publicUser });
  },
  acceptTerms(tx: Transaction, id: string, version: string, acceptedAt: Date) {
    return tx.user.update({
      where: { id },
      data: { termsVersion: version, termsAcceptedAt: acceptedAt },
      select: publicUser,
    });
  },
  delete(tx: Transaction, id: string) {
    return tx.user.delete({ where: { id }, select: publicUser });
  },
};
