import { auditRepository } from "../audit/repository.js";
import { authorize } from "../authorization/service.js";
import { groupsRepository } from "../authorization/groups-repository.js";
import { consents } from "../consents/service.js";
import { identities } from "../identity/repository.js";
import { transaction } from "../../shared/transaction.js";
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
const seconds = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));

export async function pilotMetrics(userId: string, organizationId: string, now = new Date()) {
  const data = await transaction(async (tx) => {
    await authorize(tx, userId, organizationId, "research.metrics.read");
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
    await auditRepository.append(tx, { actorId: userId, organizationId, action: "record.metrics.view", targetType: "Organization", targetId: organizationId, metadata: { participants: ids.length } });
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
