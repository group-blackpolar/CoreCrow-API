const shown = (visibility, viewer) => {
    if (!visibility)
        return true;
    if (!viewer)
        return false;
    return Boolean(visibility.roles?.includes(viewer.role) || visibility.groupIds?.some((id) => viewer.groupIds.has(id)));
};
export function filterDocumentForViewer(document, viewer) {
    if (!document.sections.some((section) => section.components.some((component) => component.visibility)))
        return document;
    const sections = document.sections.map((section) => {
        const visible = section.components.filter((component) => shown(component.visibility, viewer));
        const ids = new Set(visible.map((component) => component.id));
        const components = visible.flatMap((component) => {
            const { visibility: _hidden, ...rest } = component;
            if (rest.type !== "panel_group")
                return [rest];
            // A group only keeps members that are still delivered; an empty group disappears.
            const items = (rest.props.items ?? []).filter((item) => ids.has(item.componentId));
            return items.length ? [{ ...rest, props: { ...rest.props, items } }] : [];
        });
        return { ...section, components };
    });
    return { ...document, sections };
}
/** The viewer a member (or a read-only platform inspector, who sees what a Viewer sees) is for filtering purposes. */
export async function documentViewer(tx, organizationId, userId) {
    const membership = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } }, select: { id: true, role: true } });
    const groups = membership ? await tx.organizationGroupMember.findMany({ where: { organizationId, membershipId: membership.id }, select: { groupId: true } }) : [];
    return { role: membership?.role ?? "VIEWER", groupIds: new Set(groups.map((item) => item.groupId)) };
}
