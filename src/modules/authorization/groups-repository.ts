import type { Transaction } from "../../shared/transaction.js";

export const groupsRepository = {
  /** How many of these group ids exist in the organization (tenant-checks a list of group references). */
  countIn(tx: Transaction, organizationId: string, ids: string[]) {
    return tx.organizationGroup.count({ where: { organizationId, id: { in: ids } } });
  },
  /** The groups a membership belongs to. */
  groupIdsOf(tx: Transaction, organizationId: string, membershipId: string) {
    return tx.organizationGroupMember.findMany({ where: { organizationId, membershipId }, select: { groupId: true } }).then((rows) => rows.map((row) => row.groupId));
  },
  /** People in one group, oldest membership first (stable order for pseudonymous codes). */
  membersOf(tx: Transaction, organizationId: string, groupId: string) {
    return tx.organizationGroupMember
      .findMany({ where: { organizationId, groupId }, select: { membership: { select: { userId: true, createdAt: true } } } })
      .then((rows) => rows.map((row) => row.membership).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.userId.localeCompare(b.userId)));
  },
  list(tx: Transaction, organizationId: string) {
    return tx.organizationGroup.findMany({
      where: { organizationId },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 100,
      include: {
        permissionGrants: { select: { permission: true } },
        memberships: {
          select: { membership: { select: { userId: true } } },
        },
      },
    });
  },
  group(tx: Transaction, organizationId: string, id: string) {
    return tx.organizationGroup.findFirst({ where: { id, organizationId } });
  },
  named(tx: Transaction, organizationId: string, name: string) {
    return tx.organizationGroup.findUnique({
      where: { organizationId_name: { organizationId, name } },
    });
  },
  create(
    tx: Transaction,
    organizationId: string,
    data: { name: string; description?: string | null },
  ) {
    return tx.organizationGroup.create({ data: { organizationId, ...data } });
  },
  update(
    tx: Transaction,
    id: string,
    data: { name?: string; description?: string | null },
  ) {
    return tx.organizationGroup.update({ where: { id }, data });
  },
  remove(tx: Transaction, id: string) {
    return tx.organizationGroup.delete({ where: { id } });
  },
  addMember(
    tx: Transaction,
    organizationId: string,
    groupId: string,
    membershipId: string,
  ) {
    return tx.organizationGroupMember.upsert({
      where: { groupId_membershipId: { groupId, membershipId } },
      create: { organizationId, groupId, membershipId },
      update: {},
    });
  },
  removeMember(tx: Transaction, groupId: string, membershipId: string) {
    return tx.organizationGroupMember.deleteMany({
      where: { groupId, membershipId },
    });
  },
  grantGroup(
    tx: Transaction,
    organizationId: string,
    groupId: string,
    permission: string,
  ) {
    return tx.groupPermissionGrant.upsert({
      where: { groupId_permission: { groupId, permission } },
      create: { organizationId, groupId, permission },
      update: {},
    });
  },
  revokeGroup(tx: Transaction, groupId: string, permission: string) {
    return tx.groupPermissionGrant.deleteMany({ where: { groupId, permission } });
  },
  directGrants(
    tx: Transaction,
    organizationId: string,
    membershipId: string,
  ) {
    return tx.membershipPermissionGrant.findMany({
      where: { organizationId, membershipId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      orderBy: { permission: "asc" },
      select: { permission: true },
    });
  },
  /** Active direct grants with their expiry, for the admin screen. */
  directGrantDetails(tx: Transaction, organizationId: string, membershipId: string) {
    return tx.membershipPermissionGrant.findMany({
      where: { organizationId, membershipId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      orderBy: { permission: "asc" },
      select: { permission: true, expiresAt: true, grantedBy: true },
    });
  },
  grantDirect(
    tx: Transaction,
    organizationId: string,
    membershipId: string,
    permission: string,
    options: { expiresAt?: Date | null; grantedBy?: string } = {},
  ) {
    // Re-granting replaces the expiry: an administrator extending (or making permanent) a temporary grant is explicit.
    const data = { expiresAt: options.expiresAt ?? null, grantedBy: options.grantedBy ?? null };
    return tx.membershipPermissionGrant.upsert({
      where: { membershipId_permission: { membershipId, permission } },
      create: { organizationId, membershipId, permission, ...data },
      update: data,
    });
  },
  revokeDirect(tx: Transaction, membershipId: string, permission: string) {
    return tx.membershipPermissionGrant.deleteMany({
      where: { membershipId, permission },
    });
  },
};
