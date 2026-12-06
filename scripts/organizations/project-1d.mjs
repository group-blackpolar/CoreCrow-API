// Project-1D (Universidad de Panamá, prevention of digital gender-based violence): pilot organization. Configuration only;
// provisioning is scripts/provision-organization.mjs. LOCAL / STAGING with synthetic data only (see Project-1D ADR 0008 and 0011).
//
// Groups follow least privilege and are *additive* to the role the person already has:
//   participante  — nothing. Accepting, viewing and revoking one's own consent needs no permission (ADR 033), only identity.
//   coordinación  — reads and drafts consent documents and sees who has consented (status). Does NOT publish: publishing a text
//                   is the ethics-approved act and stays with OWNER/ADMIN.
//   investigación — the suppressed aggregate summary only; never identifiers.
// Caveat (R1): MEMBER/VIEWER still inherit CoreCrow's general permission set; these groups do not remove it.
export default {
  organization: { slug: "project-1d", name: "Project-1D", description: "Prevención de la violencia digital de género — piloto Universidad de Panamá" },
  landing: { mode: "NONE" },
  groups: [
    { name: "participante", description: "Participantes del piloto. Sin permisos adicionales: el consentimiento propio no los requiere." },
    { name: "coordinación", description: "Coordinación del piloto: documentos de consentimiento (lectura y borrador) y estado por persona.", permissions: ["consents.documents.read", "consents.documents.manage", "consents.status.read"] },
    { name: "investigación", description: "Investigación: solo el resumen agregado y suprimido de consentimientos.", permissions: ["consents.summary.read"] },
  ],
  categories: [],
};
