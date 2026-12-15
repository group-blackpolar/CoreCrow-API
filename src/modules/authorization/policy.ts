export const permissions = [
  "organization.read",
  "organization.update",
  "members.read",
  "members.manage",
  "invitations.read",
  "invitations.manage",
  "groups.read",
  "groups.manage",
  "permissions.manage",
  "audit.read",
  "commerce.read",
  "billing.read",
  "billing.manage",
  // Documents: tenant-scoped forms/quotes/orders (see ADR 020).
  "documents.read",
  "documents.create",
  "documents.update",
  "documents.delete",
  "documents.download",
  "documents.send",
  "documents.manage",
  // Evaluations (ADR 029): authoring, publication, assignment, taking, results.
  "evaluations.read",
  "evaluations.create",
  "evaluations.update",
  "evaluations.delete",
  "evaluations.publish",
  "evaluations.manage",
  "evaluations.take",
  "evaluations.results.read",
  // Consents (ADR 033): document management and consent reporting. A person's own consent (view, accept, revoke) needs no permission: it is
  // authorized by identity (and membership to accept), so no administrator can grant it for someone else or take the right to revoke away.
  "consents.documents.read",
  "consents.documents.manage",
  "consents.documents.publish",
  "consents.status.read",
  "consents.summary.read",
  // Records (ADR 035). A person's own records need no permission (identity); these cover the support directory and the aggregate.
  "support.manage",
  "research.summary.read",
  /** ADR 038: the pilot metrics dashboard. Unlike the aggregate it lists participants (name, declared attributes, counts); never content. */
  "research.metrics.read",
  // Security & access. Never part of a role's default set (see `grants`): OWNER holds them, everyone else needs an explicit grant.
  "security.overview.view",
  "security.devices.view",
  "security.devices.revoke",
  "security.sessions.view",
  "security.sessions.revoke",
  "security.ips.view",
  "security.ips.manage",
  "security.policies.view",
  "security.policies.manage",
  "security.alerts.view",
  "security.alerts.manage",
  "security.audit.view",
  "security.notifications.manage",
] as const;
export type Permission = (typeof permissions)[number];
export const northCapabilities = [
  "north.category.read",
  "north.category.create",
  "north.category.update",
  "north.category.archive",
  "north.category.delete",
  "north.subcategory.read",
  "north.subcategory.create",
  "north.subcategory.update",
  "north.subcategory.archive",
  "north.subcategory.delete",
  "north.panel.read",
  "north.panel.create",
  "north.panel.update",
  "north.panel.preview",
  "north.panel.publish",
  "north.panel.archive",
  "north.panel.delete",
  "north.content.read",
  "north.content.update",
  "north.asset.read",
  "north.asset.create",
  "north.asset.delete",
  "north.data.read",
  "north.data.query",
  "north.data.manage",
  "north.data.permission.manage",
  "north.data.script.write",
  "north.data.script.publish",
  "north.data.script.run",
  "north.permission.read",
  "north.permission.manage",
  "north.template.read",
  "north.template.create",
  "north.template.apply",
  "north.template.manage",
  "north.audit.read",
  "north.platform.manage",
  "north.organization.manage_all",
  "north.content.manage_all_tenants",
  "north.template.manage_global",
] as const;
export type NorthCapability = (typeof northCapabilities)[number];
export const northGlobalCapabilities = [
  "north.platform.manage",
  "north.organization.manage_all",
  "north.content.manage_all_tenants",
  "north.template.manage_global",
] as const;
const northCapabilitySet = new Set<string>(northCapabilities);
export const northTenantCapabilities = northCapabilities.filter(
  (capability) =>
    !northGlobalCapabilities.includes(capability as (typeof northGlobalCapabilities)[number]),
);
export function isNorthCapability(value: string): value is NorthCapability {
  return northCapabilitySet.has(value);
}
const adminExcludedConsents = new Set<string>([
  "consents.documents.manage",
  "consents.documents.publish",
  "consents.status.read",
  "consents.summary.read",
  "support.manage",
  "research.summary.read",
  "research.metrics.read",
]);
const grants: Record<string, readonly Permission[]> = {
  OWNER: permissions,
  // ADMIN keeps every pre-existing permission; security.* and the consent reporting/management permissions (CR-1) must be granted
  // explicitly (group or direct grant) by an OWNER, so adding Consents changes nothing for ADMINs of existing organizations.
  ADMIN: permissions.filter(
    (permission) => !permission.startsWith("security.") && !adminExcludedConsents.has(permission),
  ),
  BILLING_ADMIN: [
    "organization.read",
    "members.read",
    "groups.read",
    "commerce.read",
    "billing.read",
    "billing.manage",
  ],
  MEMBER: [
    "organization.read",
    "members.read",
    "groups.read",
    "commerce.read",
    "documents.read",
    "documents.create",
    "documents.update",
    "documents.download",
    "evaluations.take",
  ],
  VIEWER: [
    "organization.read",
    "members.read",
    "groups.read",
    "commerce.read",
    "documents.read",
    "documents.download",
    "evaluations.take",
  ],
};
const permissionSet = new Set<string>(permissions);

export const isSecurityPermission = (value: string) => value.startsWith("security.");

export function isPermission(value: string): value is Permission {
  return permissionSet.has(value);
}

export function effectivePermissions(
  role: string | undefined,
  groupGrants: Iterable<string> = [],
  directGrants: Iterable<string> = [],
): Permission[] {
  const resolved = new Set<Permission>(
    role && Object.hasOwn(grants, role) ? grants[role] : [],
  );
  // security.* is per person: a group grant of it is ignored, so joining a group can never escalate.
  for (const permission of groupGrants)
    if (isPermission(permission) && !isSecurityPermission(permission)) resolved.add(permission);
  for (const permission of directGrants) if (isPermission(permission)) resolved.add(permission);
  // Registry order makes resolution stable regardless of query or insertion order.
  return permissions.filter((permission) => resolved.has(permission));
}

export function allows(role: string | undefined, permission: string): boolean {
  return isPermission(permission) && effectivePermissions(role).includes(permission);
}
export function canManageRole(
  actorRole: string,
  targetRole: string,
  nextRole?: string,
) {
  return (
    actorRole === "OWNER" ||
    (actorRole === "ADMIN" &&
      [targetRole, nextRole ?? "MEMBER"].every(
        (role) =>
          role === "BILLING_ADMIN" || role === "MEMBER" || role === "VIEWER",
      ))
  );
}
