import { createHash, randomUUID } from "node:crypto";
import { DomainError, fail } from "../../shared/errors.js";
import { transaction, type Transaction } from "../../shared/transaction.js";
import { auditRepository } from "../audit/repository.js";
import { authorize } from "../authorization/service.js";
import { tenantAccess } from "../authorization/tenant-access.js";
import { MINIMUM_GROUP_SIZE } from "../consents/state.js";
import { consents } from "../consents/service.js";
import { EVIDENCE_MAX_BYTES, EVIDENCE_MAX_FILES, evidenceStore, sniffMime } from "./evidence-store.js";
import { median, susScore } from "./sus.js";
import { alertDeliveryConfigured, deliverTestAlerts } from "./alert-delivery.js";

/**
 * ADR 035. A person's records are authorized by identity, never by a permission or a user id in the request: nobody (not even an
 * OWNER) can read another person's records through this module. Creating needs membership and a current consent; reading and
 * deleting one's own never does, so withdrawing consent cannot trap data. Audit rows carry identifiers only.
 */
export const CONSENT_PURPOSE = "pilot-research";
/** Timed tasks of the usability protocol besides recording an incident (that one is `Incident.captureSeconds`). */
export const timedTasks = ["alerta", "evidencia", "apoyo"] as const;
export const incidentKinds = ["mensajes", "amenazas", "difusion", "suplantacion", "acoso", "otra"] as const;
const LIST_LIMIT = 100; // ponytail: no pagination; a pilot participant will not pass this. Add a cursor if one does.

const audit = (tx: Transaction, actorId: string, organizationId: string, action: string, targetType: string, targetId: string) =>
  auditRepository.append(tx, { actorId, organizationId, action, targetType, targetId });

async function member(tx: Transaction, userId: string, organizationId: string) {
  if (!(await tenantAccess.member(tx, organizationId, userId))) fail(404, "NOT_FOUND", "Organization not found");
}
async function writable(tx: Transaction, userId: string, organizationId: string) {
  await member(tx, userId, organizationId);
  await consents.require(tx, { organizationId, userId, purpose: CONSENT_PURPOSE });
}
const own = (userId: string, organizationId: string) => ({ organizationId, userId });
const notFound = (): never => fail(404, "RECORD_NOT_FOUND", "Record not found");

type IncidentInput = { kind?: (typeof incidentKinds)[number]; occurredAt?: string | null; channel?: string | null; description?: string | null };
const clean = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
const incidentData = (input: IncidentInput) => {
  const occurredAt = input.occurredAt === undefined ? undefined : input.occurredAt === null ? null : new Date(input.occurredAt);
  if (occurredAt && occurredAt.getTime() > Date.now() + 86_400_000) fail(422, "OCCURRED_AT_INVALID", "The date cannot be in the future");
  return { kind: input.kind, occurredAt, channel: clean(input.channel), description: clean(input.description) };
};

/** Removes the stored bytes first: if storage fails the rows stay and the person can retry; nothing is reported deleted that is not. */
async function removeObjects(keys: string[]) {
  for (const key of keys) await evidenceStore.storage.delete(key);
}

export const records = {
  incidents(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      const rows = await tx.incident.findMany({ where: own(userId, organizationId), orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: LIST_LIMIT });
      const counts = await tx.incidentEvidence.groupBy({ by: ["incidentId"], where: { ...own(userId, organizationId), incidentId: { in: rows.map((r) => r.id) } }, _count: true });
      return rows.map((r) => ({ ...r, evidenceCount: counts.find((c) => c.incidentId === r.id)?._count ?? 0 }));
    });
  },
  createIncident(userId: string, organizationId: string, input: IncidentInput & { kind: (typeof incidentKinds)[number]; captureSeconds?: number }) {
    return transaction(async (tx) => {
      await writable(tx, userId, organizationId);
      const data = incidentData(input);
      const row = await tx.incident.create({ data: { ...own(userId, organizationId), ...data, kind: input.kind, captureSeconds: input.captureSeconds ?? null } });
      await audit(tx, userId, organizationId, "record.incident.create", "Incident", row.id);
      return { ...row, evidenceCount: 0 };
    });
  },
  updateIncident(userId: string, organizationId: string, id: string, input: IncidentInput) {
    return transaction(async (tx) => {
      await writable(tx, userId, organizationId);
      const found = await tx.incident.findFirst({ where: { id, ...own(userId, organizationId) } });
      if (!found) notFound();
      const row = await tx.incident.update({ where: { id }, data: incidentData(input) });
      await audit(tx, userId, organizationId, "record.incident.update", "Incident", id);
      return { ...row, evidenceCount: await tx.incidentEvidence.count({ where: { incidentId: id } }) };
    });
  },
  async deleteIncident(userId: string, organizationId: string, id: string) {
    const keys = await transaction(async (tx) => {
      if (!(await tx.incident.findFirst({ where: { id, ...own(userId, organizationId) } }))) notFound();
      return (await tx.incidentEvidence.findMany({ where: { incidentId: id }, select: { objectKey: true } })).map((r) => r.objectKey);
    });
    await removeObjects(keys);
    await transaction(async (tx) => {
      await tx.incidentEvidence.deleteMany({ where: { incidentId: id, ...own(userId, organizationId) } });
      await tx.incident.deleteMany({ where: { id, ...own(userId, organizationId) } });
      await audit(tx, userId, organizationId, "record.incident.delete", "Incident", id);
    });
    return { deleted: true as const };
  },

  evidence(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      return tx.incidentEvidence.findMany({ where: own(userId, organizationId), orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: LIST_LIMIT });
    });
  },
  async addEvidence(userId: string, organizationId: string, input: { data: Buffer; incidentId?: string }) {
    const { data, incidentId } = input;
    if (!Buffer.isBuffer(data) || !data.length || data.length > EVIDENCE_MAX_BYTES) fail(422, "EVIDENCE_SIZE_INVALID", "The file is empty or too large");
    const mime = sniffMime(data) ?? fail(422, "EVIDENCE_TYPE_INVALID", "Only JPEG, PNG, WebP or PDF files are accepted");
    const check = async (tx: Transaction) => {
      await writable(tx, userId, organizationId);
      if (incidentId && !(await tx.incident.findFirst({ where: { id: incidentId, ...own(userId, organizationId) } }))) notFound();
      if ((await tx.incidentEvidence.count({ where: own(userId, organizationId) })) >= EVIDENCE_MAX_FILES) fail(409, "EVIDENCE_LIMIT", "The file limit was reached");
    };
    await transaction(check); // refuse before scanning and storing
    if ((await evidenceStore.scan(data)) !== "CLEAN") fail(422, "EVIDENCE_REJECTED", "The file was rejected by the malware scan");
    const objectKey = `records-evidence/${organizationId}/${randomUUID()}`;
    await evidenceStore.storage.write({ key: objectKey, mime, bytes: data });
    try {
      return await transaction(async (tx) => {
        await check(tx);
        const row = await tx.incidentEvidence.create({ data: { ...own(userId, organizationId), incidentId: incidentId ?? null, objectKey, mime, size: data.length, sha256: createHash("sha256").update(data).digest("hex") } });
        await audit(tx, userId, organizationId, "record.evidence.create", "IncidentEvidence", row.id);
        return row;
      });
    } catch (error) {
      await evidenceStore.storage.delete(objectKey).catch(() => undefined);
      throw error;
    }
  },
  async evidenceContent(userId: string, organizationId: string, id: string) {
    const row = await transaction(async (tx) => {
      await member(tx, userId, organizationId);
      const found = (await tx.incidentEvidence.findFirst({ where: { id, ...own(userId, organizationId) } })) ?? notFound();
      await audit(tx, userId, organizationId, "record.evidence.read", "IncidentEvidence", id);
      return found;
    });
    const chunks: Buffer[] = [];
    for await (const chunk of await evidenceStore.storage.openPrivateRead(row.objectKey)) chunks.push(Buffer.from(chunk as Uint8Array));
    const data = Buffer.concat(chunks);
    if (createHash("sha256").update(data).digest("hex") !== row.sha256) throw new DomainError(409, "EVIDENCE_INTEGRITY", "The stored file does not match its fingerprint");
    return { mime: row.mime, sha256: row.sha256, data: data.toString("base64") };
  },
  async deleteEvidence(userId: string, organizationId: string, id: string) {
    const row = await transaction(async (tx) => (await tx.incidentEvidence.findFirst({ where: { id, ...own(userId, organizationId) } })) ?? notFound());
    await removeObjects([row.objectKey]);
    await transaction(async (tx) => {
      await tx.incidentEvidence.deleteMany({ where: { id, ...own(userId, organizationId) } });
      await audit(tx, userId, organizationId, "record.evidence.delete", "IncidentEvidence", id);
    });
    return { deleted: true as const };
  },

  alerts(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      return tx.simulatedAlert.findMany({ where: own(userId, organizationId), orderBy: { createdAt: "desc" }, take: 10 });
    });
  },
  /** ADR 037: records the alert and queues a TEST notice to the team's fixed contact (never one chosen by the person). The
   * request never waits for the provider: delivery runs in the worker, kicked right after commit. */
  async simulateAlert(userId: string, organizationId: string) {
    const queued = alertDeliveryConfigured();
    const row = await transaction(async (tx) => {
      await writable(tx, userId, organizationId);
      // Without a WhatsApp or email contact the notice lands in the North alert inbox, which is immediate.
      const created = await tx.simulatedAlert.create({ data: { ...own(userId, organizationId), ...(queued ? { deliveryStatus: "pending" } : { deliveryStatus: "sent", deliveryChannel: "north", deliverySentAt: new Date(), deliveryNextAttemptAt: null }) } });
      await audit(tx, userId, organizationId, "record.alert.simulate", "SimulatedAlert", created.id);
      return created;
    });
    if (queued) void deliverTestAlerts();
    return row;
  },

  support(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      return tx.supportResource.findMany({ where: { organizationId }, orderBy: { createdAt: "asc" }, take: LIST_LIMIT });
    });
  },
  addSupport(userId: string, organizationId: string, input: { title: string; description: string; contact?: string | null; url?: string | null }) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "support.manage");
      const row = await tx.supportResource.create({ data: { organizationId, createdBy: userId, title: input.title.trim(), description: input.description.trim(), contact: clean(input.contact), url: clean(input.url) } });
      await audit(tx, userId, organizationId, "record.support.create", "SupportResource", row.id);
      return row;
    });
  },
  deleteSupport(userId: string, organizationId: string, id: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "support.manage");
      if (!(await tx.supportResource.deleteMany({ where: { id, organizationId } })).count) notFound();
      await audit(tx, userId, organizationId, "record.support.delete", "SupportResource", id);
      return { deleted: true as const };
    });
  },

  mySus(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await member(tx, userId, organizationId);
      const row = await tx.susResponse.findFirst({ where: own(userId, organizationId), orderBy: { createdAt: "desc" } });
      return { score: row?.score ?? null, answeredAt: row?.createdAt ?? null };
    });
  },
  answerSus(userId: string, organizationId: string, answers: number[]) {
    return transaction(async (tx) => {
      await writable(tx, userId, organizationId);
      const row = await tx.susResponse.create({ data: { ...own(userId, organizationId), answers, score: susScore(answers) } });
      await audit(tx, userId, organizationId, "record.sus.answer", "SusResponse", row.id);
      return { score: row.score, answeredAt: row.createdAt };
    });
  },

  /** Stores how long one protocol task took. No content, and the person is never exposed: only medians are read back. */
  recordTiming(userId: string, organizationId: string, task: (typeof timedTasks)[number], seconds: number) {
    return transaction(async (tx) => {
      await writable(tx, userId, organizationId);
      await tx.taskTiming.create({ data: { ...own(userId, organizationId), task, seconds } });
      return { recorded: true as const };
    });
  },

  /**
   * Aggregate only. Every figure is withheld (null) unless at least MINIMUM_GROUP_SIZE different people are behind it, and the
   * server owns that threshold. No identifiers, no free text, no per-person rows.
   */
  research(userId: string, organizationId: string) {
    return transaction(async (tx) => {
      await authorize(tx, userId, organizationId, "research.summary.read");
      const incidents = await tx.incident.findMany({ where: { organizationId }, select: { userId: true, captureSeconds: true } });
      const sus = await tx.susResponse.findMany({ where: { organizationId }, select: { userId: true, score: true }, orderBy: { createdAt: "asc" } });
      const timings = await tx.taskTiming.findMany({ where: { organizationId }, select: { userId: true, task: true, seconds: true } });
      const people = (rows: { userId: string }[]) => new Set(rows.map((r) => r.userId)).size;
      const enough = (rows: { userId: string }[]) => people(rows) >= MINIMUM_GROUP_SIZE;
      const latestSus = [...new Map(sus.map((r) => [r.userId, r.score])).values()];
      const timed = incidents.filter((r) => r.captureSeconds !== null);
      await auditRepository.append(tx, { actorId: userId, organizationId, action: "record.research.view", targetType: "Organization", targetId: organizationId });
      return {
        minimumGroupSize: MINIMUM_GROUP_SIZE,
        participants: enough(incidents) ? people(incidents) : null,
        incidents: enough(incidents) ? incidents.length : null,
        medianCaptureSeconds: enough(timed) ? median(timed.map((r) => r.captureSeconds!)) : null,
        susResponses: enough(sus) ? latestSus.length : null,
        susAverage: enough(sus) ? Math.round((latestSus.reduce((a, b) => a + b, 0) / latestSus.length) * 10) / 10 : null,
        taskMedianSeconds: Object.fromEntries(timedTasks.map((task) => {
          const rows = timings.filter((r) => r.task === task);
          return [task, enough(rows) ? median(rows.map((r) => r.seconds)) : null];
        })) as Record<(typeof timedTasks)[number], number | null>,
      };
    });
  },
};
