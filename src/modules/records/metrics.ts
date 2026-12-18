import { Prisma } from "../../lib/database.js";
import { fail } from "../../shared/errors.js";
import { auditRepository } from "../audit/repository.js";
import { authorize } from "../authorization/service.js";
import { groupsRepository } from "../authorization/groups-repository.js";
import { consents } from "../consents/service.js";
import { identities } from "../identity/repository.js";
import { transaction, type Transaction } from "../../shared/transaction.js";
import { toCsv, toXlsx, type ExportColumn, type ExportValue } from "../north/data/export-format.js";
import { median } from "./sus.js";
import { CONSENT_PURPOSE, timedTasks } from "./service.js";

/**
 * ADR 038. The pilot metrics dashboard (North): totals, breakdowns, one row per participant and the recent audit trail. Needs
 * `research.metrics.read`, which only OWNER holds by default. It never returns record content (descriptions, files, free text):
 * only counts, dates, declared attributes and the name the person chose. Each participant also gets a pseudonymous code (P-001…)
 * in a stable order, so exports can drop names. Every read is audited.
 */
const PARTICIPANT_GROUP = "participante";
const AUDIT_ROWS = 200;
const SIGNUP_DAYS = 60;

const count = <T extends string>(values: (T | null)[]) => {
  const out: Record<string, number> = {};
  for (const value of values) out[value ?? "sin-dato"] = (out[value ?? "sin-dato"] ?? 0) + 1;
  return out;
};
const perUser = (rows: { userId: string }[]) => {
  const out = new Map<string, number>();
  for (const row of rows) out.set(row.userId, (out.get(row.userId) ?? 0) + 1);
  return out;
};
/**
 * The pilot data belongs to the organization that publishes the pilot view (a `pilot_workspace` component of that kind): any other
 * organization is refused here, whatever permissions its people hold. Unpublishing the view turns the data off again.
 */
export async function requirePilotView(tx: Transaction, organizationId: string, view: "metrics" | "alerts") {
  const [row] = await tx.$queryRaw<{ found: number }[]>(Prisma.sql`
    SELECT 1 AS found FROM "NorthPanel" p JOIN "NorthPanelRevision" r ON r."id" = p."publishedRevisionId"
    WHERE p."organizationId" = ${organizationId} AND p."status" = 'PUBLISHED'
      AND jsonb_path_exists(r."document", '$.sections[*].components[*] ? (@.type == "pilot_workspace" && @.props.view == $view)', jsonb_build_object('view', ${view}::text))
    LIMIT 1`);
  if (!row) fail(403, "FORBIDDEN", "This organization has no pilot view");
}
const seconds = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));

export async function pilotMetrics(userId: string, organizationId: string, now = new Date(), trail: { action: string; metadata?: Record<string, string | number | boolean> } = { action: "record.metrics.view" }) {
  const data = await transaction(async (tx) => {
    await authorize(tx, userId, organizationId, "research.metrics.read");
    await requirePilotView(tx, organizationId, "metrics");
    const group = await groupsRepository.named(tx, organizationId, PARTICIPANT_GROUP);
    const members = group ? await groupsRepository.membersOf(tx, organizationId, group.id) : [];
    const ids = members.map((m) => m.userId);
    const where = { organizationId, userId: { in: ids } };
    const [people, profiles, consent, incidents, evidence, alerts, sus, timings] = await Promise.all([
      identities.summaries(tx, ids),
      tx.participantProfile.findMany({ where, select: { userId: true, role: true, ageRange: true, gender: true, createdAt: true } }),
      consents.statusesFor(tx, organizationId, CONSENT_PURPOSE, ids),
      tx.incident.findMany({ where, select: { userId: true, captureSeconds: true } }),
      tx.incidentEvidence.findMany({ where, select: { userId: true } }),
      tx.simulatedAlert.findMany({ where, select: { userId: true, createdAt: true, deliveryStatus: true, deliveryChannel: true, deliverySentAt: true } }),
      tx.susResponse.findMany({ where, select: { userId: true, score: true }, orderBy: { createdAt: "asc" } }),
      tx.taskTiming.findMany({ where, select: { task: true, seconds: true } }),
    ]);
    await auditRepository.append(tx, { actorId: userId, organizationId, action: trail.action, targetType: "Organization", targetId: organizationId, metadata: { participants: ids.length, ...trail.metadata } });
    return { members, people, profiles, consent, incidents, evidence, alerts, sus, timings };
  });
  const { members, consent, incidents, evidence, alerts, sus, timings } = data;
  const names = new Map(data.people.map((p) => [p.id, p.name]));
  const profiles = new Map(data.profiles.map((p) => [p.userId, p]));
  const code = new Map(members.map((m, i) => [m.userId, `P-${String(i + 1).padStart(3, "0")}`]));
  const incidentsBy = perUser(incidents);
  const evidenceBy = perUser(evidence);
  const alertsBy = perUser(alerts);
  const deliveredBy = perUser(alerts.filter((a) => a.deliveryStatus === "sent"));
  const latestSus = new Map(sus.map((r) => [r.userId, r.score]));
  const delivered = alerts.filter((a) => a.deliveryStatus === "sent" && a.deliverySentAt);
  const susScores = [...latestSus.values()];

  const signups = new Map<string, number>();
  const since = now.getTime() - SIGNUP_DAYS * 86_400_000;
  for (const m of members) {
    const at = profiles.get(m.userId)?.createdAt ?? m.createdAt;
    if (at.getTime() >= since) signups.set(at.toISOString().slice(0, 10), (signups.get(at.toISOString().slice(0, 10)) ?? 0) + 1);
  }

  const audit = (await auditRepository.list(organizationId, AUDIT_ROWS)).map((row) => ({
    at: row.createdAt,
    action: row.action,
    // Participants appear by code; anyone else (staff) by name. Metadata is never returned: it is for the audit screen.
    actor: row.actorId ? (code.get(row.actorId) ?? null) : null,
    staff: Boolean(row.actorId && !code.has(row.actorId)),
    targetType: row.targetType,
  }));

  return {
    generatedAt: now,
    totals: {
      participants: members.length,
      registeredPublicly: profiles.size,
      consentActive: [...consent.values()].filter((s) => s === "ACTIVE").length,
      consentRevoked: [...consent.values()].filter((s) => s === "REVOKED").length,
      incidents: incidents.length,
      evidenceFiles: evidence.length,
      alerts: alerts.length,
      alertsDelivered: delivered.length,
      susResponses: susScores.length,
    },
    susAverage: susScores.length ? Math.round((susScores.reduce((a, b) => a + b, 0) / susScores.length) * 10) / 10 : null,
    medianCaptureSeconds: median(incidents.flatMap((r) => (r.captureSeconds === null ? [] : [r.captureSeconds]))),
    medianAlertDeliverySeconds: median(delivered.map((a) => seconds(a.createdAt, a.deliverySentAt!))),
    taskMedianSeconds: Object.fromEntries(timedTasks.map((task) => [task, median(timings.filter((t) => t.task === task).map((t) => t.seconds))])) as Record<(typeof timedTasks)[number], number | null>,
    byRole: count(members.map((m) => profiles.get(m.userId)?.role ?? null)),
    byAgeRange: count(members.map((m) => profiles.get(m.userId)?.ageRange ?? null)),
    byGender: count(members.map((m) => profiles.get(m.userId)?.gender ?? null)),
    byConsent: count(members.map((m) => consent.get(m.userId) ?? "NONE")),
    alertsByChannel: count(delivered.map((a) => a.deliveryChannel)),
    signupsByDay: [...signups].sort(([a], [b]) => a.localeCompare(b)).map(([date, n]) => ({ date, count: n })),
    participants: members.map((m) => {
      const profile = profiles.get(m.userId);
      return {
        code: code.get(m.userId)!,
        name: names.get(m.userId) ?? null,
        role: profile?.role ?? null,
        ageRange: profile?.ageRange ?? null,
        gender: profile?.gender ?? null,
        registeredAt: profile?.createdAt ?? m.createdAt,
        consent: consent.get(m.userId) ?? "NONE",
        incidents: incidentsBy.get(m.userId) ?? 0,
        evidenceFiles: evidenceBy.get(m.userId) ?? 0,
        alerts: alertsBy.get(m.userId) ?? 0,
        alertsDelivered: deliveredBy.get(m.userId) ?? 0,
        susScore: latestSus.get(m.userId) ?? null,
      };
    }),
    audit,
  };
}

export const metricsTables = ["participants", "summary", "audit"] as const;
const SHEETS: Record<(typeof metricsTables)[number], string> = { participants: "participantes", summary: "resumen", audit: "auditoria" };

/**
 * The same figures as a file. Names are left out unless asked for (`names`): the default export is pseudonymous (codes only).
 * Cells go through the shared export formatter, which neutralises spreadsheet formulas. The export is audited, names flag included.
 */
export async function exportPilotMetrics(userId: string, organizationId: string, input: { table: (typeof metricsTables)[number]; format: "csv" | "xlsx"; names: boolean }, now = new Date()) {
  const m = await pilotMetrics(userId, organizationId, now, { action: "record.metrics.export", metadata: { table: input.table, format: input.format, names: input.names } });
  let columns: ExportColumn[];
  let rows: Array<Record<string, ExportValue>>;
  if (input.table === "participants") {
    columns = [
      { key: "code", label: "Código" }, ...(input.names ? [{ key: "name", label: "Nombre" }] : []), { key: "role", label: "Rol" }, { key: "ageRange", label: "Edad" },
      { key: "gender", label: "Género" }, { key: "registeredAt", label: "Registro (UTC)" }, { key: "consent", label: "Consentimiento" }, { key: "incidents", label: "Registros" },
      { key: "evidenceFiles", label: "Evidencias" }, { key: "alerts", label: "Alertas" }, { key: "alertsDelivered", label: "Avisos entregados" }, { key: "susScore", label: "SUS" },
    ];
    rows = m.participants.map((p) => ({ ...p, registeredAt: p.registeredAt.toISOString() }));
  } else if (input.table === "audit") {
    columns = [{ key: "at", label: "Fecha (UTC)" }, { key: "action", label: "Acción" }, { key: "actor", label: "Actor" }, { key: "targetType", label: "Tipo" }];
    rows = m.audit.map((a) => ({ at: a.at.toISOString(), action: a.action, actor: a.actor ?? (a.staff ? "equipo" : ""), targetType: a.targetType }));
  } else {
    columns = [{ key: "metric", label: "Métrica" }, { key: "value", label: "Valor" }];
    const tally = (prefix: string, values: Record<string, number>) => Object.entries(values).map(([k, v]) => ({ metric: `${prefix}: ${k}`, value: v }));
    rows = [
      { metric: "Generado (UTC)", value: m.generatedAt.toISOString() },
      ...Object.entries(m.totals).map(([k, v]) => ({ metric: k, value: v })),
      { metric: "SUS promedio", value: m.susAverage },
      { metric: "Mediana captura (s)", value: m.medianCaptureSeconds },
      { metric: "Mediana entrega de aviso (s)", value: m.medianAlertDeliverySeconds },
      ...Object.entries(m.taskMedianSeconds).map(([k, v]) => ({ metric: `Mediana tarea ${k} (s)`, value: v })),
      ...tally("Rol", m.byRole), ...tally("Edad", m.byAgeRange), ...tally("Género", m.byGender), ...tally("Consentimiento", m.byConsent), ...tally("Canal de aviso", m.alertsByChannel),
    ];
  }
  const stamp = now.toISOString().slice(0, 10);
  const filename = `project-1d-${SHEETS[input.table]}-${stamp}.${input.format}`;
  const content = input.format === "csv" ? Buffer.from(toCsv(columns, rows), "utf8") : toXlsx(columns, rows, SHEETS[input.table]);
  const mime = input.format === "csv" ? "text/csv;charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  return { format: input.format, filename, mime, rows: rows.length, contentBase64: content.toString("base64") };
}

const INBOX_ROWS = 200;
/**
 * The alert inbox (North): every test alert of the pilot with who sent it (name, code, role) and when, newest first. The North
 * panel is where alerts arrive when no WhatsApp or email contact is configured (ADR 037). Same permission as the dashboard;
 * every read is audited, because it shows names.
 */
export async function alertInbox(userId: string, organizationId: string) {
  return transaction(async (tx) => {
    await authorize(tx, userId, organizationId, "research.metrics.read");
    await requirePilotView(tx, organizationId, "alerts");
    const group = await groupsRepository.named(tx, organizationId, PARTICIPANT_GROUP);
    const members = group ? await groupsRepository.membersOf(tx, organizationId, group.id) : [];
    const code = new Map(members.map((m, i) => [m.userId, `P-${String(i + 1).padStart(3, "0")}`]));
    const alerts = await tx.simulatedAlert.findMany({ where: { organizationId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: INBOX_ROWS });
    const ids = [...new Set(alerts.map((a) => a.userId))];
    const [people, profiles] = await Promise.all([
      identities.summaries(tx, ids),
      tx.participantProfile.findMany({ where: { organizationId, userId: { in: ids } }, select: { userId: true, role: true } }),
    ]);
    const names = new Map(people.map((p) => [p.id, p.name]));
    const roles = new Map(profiles.map((p) => [p.userId, p.role]));
    await auditRepository.append(tx, { actorId: userId, organizationId, action: "record.alerts.inbox.view", targetType: "Organization", targetId: organizationId, metadata: { alerts: alerts.length } });
    return alerts.map((a) => ({
      id: a.id, at: a.createdAt, name: names.get(a.userId) ?? null, code: code.get(a.userId) ?? null, role: roles.get(a.userId) ?? null,
      deliveryStatus: a.deliveryStatus, deliveryChannel: a.deliveryChannel,
    }));
  });
}
