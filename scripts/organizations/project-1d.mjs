// Project-1D (Universidad de Panamá, prevention of digital gender-based violence): pilot organization. Configuration only;
// provisioning is scripts/provision-organization.mjs. LOCAL / STAGING with synthetic data only (see Project-1D ADR 0008 and 0011).
//
// Groups follow least privilege and are *additive* to the role the person already has:
//   participante  — nothing. Accepting, viewing and revoking one's own consent needs no permission (ADR 033), only identity.
//   coordinación  — reads and drafts consent documents and sees who has consented (status). Does NOT publish: publishing a text
//                   is the ethics-approved act and stays with OWNER/ADMIN.
//   investigación — the suppressed aggregate summary only; never identifiers.
// Caveat (R1): MEMBER/VIEWER still inherit CoreCrow's general permission set; these groups do not remove it.
//
// Pilot views (ADR 038): the metrics dashboard and the alert inbox are this organization's own pages (a `pilot_workspace` component), not
// generic Administration entries. Their audience is OWNER, the only role that holds `research.metrics.read` by default; CORECROW also refuses
// the pilot data to any organization that does not publish such a view.
const owners = { type: "ROLES", roles: ["OWNER"] };
const pilotView = (slug, es, en, icon, view) => ({ slug, name: { es, en }, icon, audience: owners, component: { id: "pilot", type: "pilot_workspace", props: { view } } });

export default {
  organization: { slug: "project-1d", name: "Project-1D", description: "Prevención de la violencia digital de género — piloto Universidad de Panamá" },
  landing: { mode: "NONE" },
  groups: [
    { name: "participante", description: "Participantes del piloto. Sin permisos adicionales: el consentimiento propio no los requiere." },
    { name: "coordinación", description: "Coordinación del piloto: documentos de consentimiento (lectura y borrador) y estado por persona.", permissions: ["consents.documents.read", "consents.documents.manage", "consents.status.read"] },
    { name: "investigación", description: "Investigación: solo el resumen agregado y suprimido de consentimientos.", permissions: ["consents.summary.read"] },
  ],
  panelPerSubcategory: { slug: "overview" },
  categories: [
    { slug: "piloto", name: { es: "Piloto", en: "Pilot" }, icon: "bars", subcategories: [
      pilotView("metricas", "Métricas del piloto", "Pilot metrics", "bars", "metrics"),
      pilotView("alertas", "Alertas", "Alerts", "bell", "alerts"),
    ] },
  ],
};
