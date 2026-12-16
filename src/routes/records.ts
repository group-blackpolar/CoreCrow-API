import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { contract } from "../contracts/route.js";
import * as s from "../contracts/schemas.js";
import { EVIDENCE_MAX_BYTES } from "../modules/records/evidence-store.js";
import { incidentKinds, records, timedTasks } from "../modules/records/service.js";
import { alertInbox, exportPilotMetrics, metricsTables, pilotMetrics } from "../modules/records/metrics.js";

/** Records (ADR 035), under /organizations/:organizationId/records. No route takes a user id: the subject is the signed-in person. */
const tag = "Records";
const base = "/organizations/:organizationId/records";
const read = { scope: "records:self:read" } as const;
const write = { scope: "records:self:write" } as const;
const limited = { rateLimit: 60, perSession: true } as const;

const kind = z.enum(incidentKinds);
const fields = { occurredAt: z.string().datetime().nullable().optional(), channel: z.string().max(100).nullable().optional(), description: z.string().max(4000).nullable().optional() };
const incident = z.object({ id: s.id, kind: z.string(), occurredAt: s.date.nullable(), channel: z.string().nullable(), description: z.string().nullable(), createdAt: s.date, updatedAt: s.date, evidenceCount: z.number().int() });
const evidence = z.object({ id: s.id, incidentId: s.id.nullable(), mime: z.string(), size: z.number().int(), sha256: z.string(), createdAt: s.date });
const alert = z.object({
  id: s.id, createdAt: s.date,
  /** ADR 037: where the test notice stands. `none` = recorded before notices existed; `not_configured` = no team contact (before the North inbox); `north` channel = delivered to the North alert inbox. */
  deliveryStatus: z.enum(["pending", "processing", "sent", "failed", "not_configured", "none"]),
  deliveryChannel: z.enum(["whatsapp", "email", "north"]).nullable(),
  deliverySentAt: s.date.nullable(),
});
const resource = z.object({ id: s.id, title: z.string(), description: z.string(), contact: z.string().nullable(), url: z.string().nullable() });
const susState = z.object({ score: z.number().nullable(), answeredAt: s.date.nullable() });
const deleted = z.object({ deleted: z.literal(true) });
const incidentParams = s.orgParams.extend({ incidentId: s.id });
const evidenceParams = s.orgParams.extend({ evidenceId: s.id });
const resourceParams = s.orgParams.extend({ resourceId: s.id });
const httpsUrl = z.string().url().max(500).regex(/^https:/);

export async function recordRoutes(app: FastifyInstance) {
  contract(app, { method: "GET", url: `${base}/incidents`, tag, summary: "The caller's own incident records", service: read, params: s.orgParams, response: z.array(incident),
    run: ({ user, params }) => records.incidents(user.id, params.organizationId) });
  contract(app, { method: "POST", url: `${base}/incidents`, tag, status: 201, ...limited, summary: "Record what happened (membership and current consent required)", service: write, params: s.orgParams,
    body: z.object({ kind, ...fields, captureSeconds: z.number().int().min(0).max(3600).optional() }).strict(), response: incident,
    run: ({ user, params, body }) => records.createIncident(user.id, params.organizationId, body) });
  contract(app, { method: "PATCH", url: `${base}/incidents/:incidentId`, tag, ...limited, summary: "Add or change details of an own record", service: write, params: incidentParams,
    body: z.object({ kind: kind.optional(), ...fields }).strict(), response: incident,
    run: ({ user, params, body }) => records.updateIncident(user.id, params.organizationId, params.incidentId, body) });
  contract(app, { method: "DELETE", url: `${base}/incidents/:incidentId`, tag, ...limited, summary: "Permanently delete an own record and its files", service: write, params: incidentParams, response: deleted,
    run: ({ user, params }) => records.deleteIncident(user.id, params.organizationId, params.incidentId) });

  contract(app, { method: "GET", url: `${base}/evidence`, tag, summary: "The caller's own evidence files (metadata only)", service: read, params: s.orgParams, response: z.array(evidence),
    run: ({ user, params }) => records.evidence(user.id, params.organizationId) });
  // Raw bytes, scoped parser: every JSON route keeps its 32 KiB body limit.
  await app.register(async (scope) => {
    scope.addContentTypeParser(["image/jpeg", "image/png", "image/webp", "application/pdf"], { parseAs: "buffer", bodyLimit: EVIDENCE_MAX_BYTES + 1024 }, (_request, body, done) => done(null, body));
    contract(scope, { method: "POST", url: `${base}/evidence`, tag, status: 201, rateLimit: 20, perSession: true, summary: "Upload one file (raw body: JPEG, PNG, WebP or PDF); scanned before it is stored", service: write,
      params: s.orgParams, query: z.object({ incidentId: s.id.optional() }).strict(), response: evidence,
      run: ({ user, params, query, request }) => records.addEvidence(user.id, params.organizationId, { data: request.body as Buffer, ...(query.incidentId ? { incidentId: query.incidentId } : {}) }) });
  });
  contract(app, { method: "GET", url: `${base}/evidence/:evidenceId/content`, tag, ...limited, summary: "Download an own file (base64), verified against its SHA-256", service: read, params: evidenceParams,
    response: z.object({ mime: z.string(), sha256: z.string(), data: z.string() }),
    run: ({ user, params }) => records.evidenceContent(user.id, params.organizationId, params.evidenceId) });
  contract(app, { method: "DELETE", url: `${base}/evidence/:evidenceId`, tag, ...limited, summary: "Permanently delete an own file", service: write, params: evidenceParams, response: deleted,
    run: ({ user, params }) => records.deleteEvidence(user.id, params.organizationId, params.evidenceId) });

  contract(app, { method: "GET", url: `${base}/alerts`, tag, summary: "The caller's own alert rehearsals", service: read, params: s.orgParams, response: z.array(alert),
    run: ({ user, params }) => records.alerts(user.id, params.organizationId) });
  contract(app, { method: "POST", url: `${base}/alerts`, tag, status: 201, rateLimit: 20, perSession: true, summary: "Discreet alert (pilot): queues a TEST notice to the team's fixed contact (ADR 037); never to a contact chosen by the person", service: write, params: s.orgParams, response: alert,
    run: ({ user, params }) => records.simulateAlert(user.id, params.organizationId) });

  contract(app, { method: "GET", url: `${base}/support`, tag, summary: "The organization's support directory (membership required)", service: read, params: s.orgParams, response: z.array(resource),
    run: ({ user, params }) => records.support(user.id, params.organizationId) });
  contract(app, { method: "POST", url: `${base}/support`, tag, status: 201, ...limited, summary: "Add a support resource (needs support.manage)", service: { scope: "support:manage" }, params: s.orgParams,
    body: z.object({ title: z.string().trim().min(1).max(120), description: z.string().trim().min(1).max(600), contact: z.string().max(200).nullable().optional(), url: httpsUrl.nullable().optional() }).strict(), response: resource,
    run: ({ user, params, body }) => records.addSupport(user.id, params.organizationId, body) });
  contract(app, { method: "DELETE", url: `${base}/support/:resourceId`, tag, ...limited, summary: "Remove a support resource (needs support.manage)", service: { scope: "support:manage" }, params: resourceParams, response: deleted,
    run: ({ user, params }) => records.deleteSupport(user.id, params.organizationId, params.resourceId) });

  contract(app, { method: "GET", url: `${base}/sus/me`, tag, summary: "The caller's latest usability score", service: read, params: s.orgParams, response: susState,
    run: ({ user, params }) => records.mySus(user.id, params.organizationId) });
  contract(app, { method: "POST", url: `${base}/sus`, tag, status: 201, rateLimit: 10, perSession: true, summary: "Answer the System Usability Scale (membership and current consent required)", service: write, params: s.orgParams,
    body: z.object({ answers: z.array(z.number().int().min(1).max(5)).length(10) }).strict(), response: susState,
    run: ({ user, params, body }) => records.answerSus(user.id, params.organizationId, body.answers) });
  contract(app, { method: "POST", url: `${base}/timings`, tag, status: 201, ...limited, summary: "How many seconds one usability-protocol task took (membership and current consent required)", service: write, params: s.orgParams,
    body: z.object({ task: z.enum(timedTasks), seconds: z.number().int().min(0).max(3600) }).strict(), response: z.object({ recorded: z.literal(true) }),
    run: ({ user, params, body }) => records.recordTiming(user.id, params.organizationId, body.task, body.seconds) });
  contract(app, { method: "GET", url: `${base}/research`, tag, summary: "Suppressed aggregate for the study: no identifiers, no free text (needs research.summary.read)", service: { scope: "research:summary:read" }, params: s.orgParams,
    response: z.object({ minimumGroupSize: z.number().int(), participants: z.number().int().nullable(), incidents: z.number().int().nullable(), medianCaptureSeconds: z.number().nullable(), susResponses: z.number().int().nullable(), susAverage: z.number().nullable(), taskMedianSeconds: z.object({ alerta: z.number().nullable(), evidencia: z.number().nullable(), apoyo: z.number().nullable() }) }),
    run: ({ user, params }) => records.research(user.id, params.organizationId) });
  // ADR 038: North dashboard only (browser session); not open to services. Counts and declared attributes, never record content.
  const tally = z.record(z.string(), z.number().int());
  const n = z.number().int();
  contract(app, { method: "GET", url: `${base}/metrics`, tag, summary: "Pilot metrics dashboard: totals, breakdowns, one row per participant with a pseudonymous code, recent audit (needs research.metrics.read)", params: s.orgParams,
    response: z.object({
      generatedAt: s.date,
      totals: z.object({ participants: n, registeredPublicly: n, consentActive: n, consentRevoked: n, incidents: n, evidenceFiles: n, alerts: n, alertsDelivered: n, susResponses: n }),
      susAverage: z.number().nullable(), medianCaptureSeconds: z.number().nullable(), medianAlertDeliverySeconds: z.number().nullable(),
      taskMedianSeconds: z.object({ alerta: z.number().nullable(), evidencia: z.number().nullable(), apoyo: z.number().nullable() }),
      byRole: tally, byAgeRange: tally, byGender: tally, byConsent: tally, alertsByChannel: tally,
      signupsByDay: z.array(z.object({ date: z.string(), count: n })),
      participants: z.array(z.object({
        code: z.string(), name: z.string().nullable(), role: z.string().nullable(), ageRange: z.string().nullable(), gender: z.string().nullable(), registeredAt: s.date,
        consent: z.enum(["NONE", "ACTIVE", "OUTDATED", "REVOKED"]), incidents: n, evidenceFiles: n, alerts: n, alertsDelivered: n, susScore: z.number().nullable(),
      })),
      audit: z.array(z.object({ at: s.date, action: z.string(), actor: z.string().nullable(), staff: z.boolean(), targetType: z.string().nullable() })),
    }),
    run: ({ user, params }) => pilotMetrics(user.id, params.organizationId) });
  contract(app, { method: "GET", url: `${base}/alerts/inbox`, tag, summary: "Alert inbox (North): every test alert with the sender's name, code and role, newest first (needs research.metrics.read; audited)", params: s.orgParams,
    response: z.array(z.object({ id: s.id, at: s.date, name: z.string().nullable(), code: z.string().nullable(), role: z.string().nullable(), deliveryStatus: z.string(), deliveryChannel: z.string().nullable() })),
    run: ({ user, params }) => alertInbox(user.id, params.organizationId) });
  contract(app, { method: "POST", url: `${base}/metrics/export`, tag, rateLimit: 30, summary: "Pilot metrics as CSV or Excel; pseudonymous unless names are asked for (needs research.metrics.read; audited)", params: s.orgParams,
    body: z.object({ table: z.enum(metricsTables), format: z.enum(["csv", "xlsx"]), names: z.boolean().default(false) }).strict(),
    response: z.object({ format: z.enum(["csv", "xlsx"]), filename: z.string(), mime: z.string(), rows: n, contentBase64: z.string() }),
    run: ({ user, params, body }) => exportPilotMetrics(user.id, params.organizationId, body) });
}
