import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SMTPServer } from "smtp-server";

/** ADR 035 end to end against a dedicated *_test database. Synthetic data only. */
test("records: own-only access, consent gate, evidence lifecycle, support permission, suppressed aggregate", { skip: !process.env.TEST_DATABASE_URL, timeout: 600_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL = "http://localhost:4000";
  process.env.BETTER_AUTH_SECRET = "isolated-tests-only-strong-secret-1234567890";
  process.env.TRUSTED_ORIGINS = "http://localhost:3000";
  process.env.SMTP_URL = "smtp://127.0.0.1:5551?ignoreTLS=true";
  process.env.MAIL_FROM = "accounts@blackpolar.test";

  const messages: string[] = [];
  const smtp = new SMTPServer({ disabledCommands: ["AUTH", "STARTTLS"], onData(stream, _s, cb) { let v = ""; stream.on("data", (d) => { v += d; }); stream.on("end", () => { messages.push(v); cb(); }); } });
  await new Promise<void>((resolve) => smtp.listen(5551, "127.0.0.1", resolve));
  const { buildApp } = await import("../src/app.js");
  const { prisma } = await import("../src/lib/database.js");
  const { configureEvidenceStore } = await import("../src/modules/records/evidence-store.js");
  const { FakeObjectStorage } = await import("../src/infrastructure/object-storage.js");
  const storage = new FakeObjectStorage();
  let verdict: "CLEAN" | "INFECTED" = "CLEAN";
  configureEvidenceStore({ storage, scan: async () => verdict });
  const app = await buildApp({ logger: false });
  await app.ready();
  t.after(async () => { await app.close(); await prisma.$disconnect(); await new Promise<void>((resolve) => smtp.close(() => resolve())); });

  const prefix = randomUUID().slice(0, 8);
  const password = "Test-password-only-123!";
  let n = 0;
  type Method = "GET" | "POST" | "PATCH" | "DELETE";
  const call = (method: Method, url: string, cookie?: string, payload?: unknown, contentType?: string) =>
    app.inject({ method, url, remoteAddress: `127.1.${Math.floor(n / 250)}.${(n++ % 250) + 1}`, headers: { origin: "http://localhost:3000", ...(cookie ? { cookie } : {}), ...(contentType ? { "content-type": contentType } : {}) }, ...(payload === undefined ? {} : { payload: payload as object }) });
  type Res = Awaited<ReturnType<typeof call>>;
  const status = (response: Res, expected: number) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); return response.body ? response.json() : null; };
  const code = (response: Res, expected: number, error: string) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); assert.equal(response.json().error.code, error, response.body); };

  async function account(label: string) {
    const email = `${prefix}-${label}@blackpolar.test`;
    status(await call("POST", "/v1/auth/sign-up/email", undefined, { email, password, name: label }), 200);
    const verification = messages.at(-1)!.replace(/=\r?\n/g, "").match(/verification code is: (\d{6})/i)?.[1];
    status(await call("POST", "/v1/identity/verification/confirm", undefined, { email, code: verification }), 200);
    const login = await call("POST", "/v1/auth/sign-in/email", undefined, { email, password });
    status(login, 200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    return { id: user.id, cookie: login.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`).join("; ") };
  }

  const owner = await account("owner");
  const ana = await account("ana");
  const bea = await account("bea");
  const org = status(await call("POST", "/v1/organizations", owner.cookie, { name: `Rec ${prefix}` }), 201).id as string;
  for (const person of [ana, bea]) await prisma.membership.create({ data: { organizationId: org, userId: person.id, role: "MEMBER" } });
  const base = `/v1/organizations/${org}/records`;
  const consentBase = `/v1/organizations/${org}/consents`;
  const doc = status(await call("POST", `${consentBase}/documents`, owner.cookie, { purpose: "pilot-research", title: "Synthetic", body: "Synthetic text" }), 201);
  const version = status(await call("POST", `${consentBase}/documents/${doc.id}/publish`, owner.cookie, { expectedRevision: doc.draftRevision, materialChange: true, justification: "test" }), 201);
  const accept = (cookie: string) => call("POST", `${consentBase}/documents/${doc.id}/accept`, cookie, { versionId: version.id, contentHash: version.contentHash });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("synthetic")]);

  await t.test("creating needs a current consent", async () => {
    code(await call("POST", `${base}/incidents`, ana.cookie, { kind: "amenazas" }), 403, "CONSENT_REQUIRED");
    status(await accept(ana.cookie), 200);
    status(await accept(bea.cookie), 200);
  });

  let incidentId = "";
  await t.test("records are only ever the caller's own, even for the OWNER", async () => {
    const created = status(await call("POST", `${base}/incidents`, ana.cookie, { kind: "amenazas", captureSeconds: 8 }), 201);
    incidentId = created.id;
    status(await call("PATCH", `${base}/incidents/${incidentId}`, ana.cookie, { description: "detalle sintético" }), 200);
    for (const other of [bea, owner]) {
      assert.deepEqual(status(await call("GET", `${base}/incidents`, other.cookie), 200), []);
      code(await call("PATCH", `${base}/incidents/${incidentId}`, other.cookie, { description: "x" }), other === owner ? 403 : 404, other === owner ? "CONSENT_REQUIRED" : "RECORD_NOT_FOUND");
      code(await call("DELETE", `${base}/incidents/${incidentId}`, other.cookie), 404, "RECORD_NOT_FOUND");
    }
    assert.equal((await prisma.incident.count({ where: { organizationId: org } })), 1);
    const audit = await prisma.auditLog.findMany({ where: { organizationId: org, action: { startsWith: "record." } } });
    assert.ok(audit.length >= 2);
    assert.ok(!JSON.stringify(audit).includes("detalle sintético"), "audit must not carry content");
  });

  await t.test("evidence: signature, scan verdict, fingerprint, isolation and real deletion", async () => {
    const upload = (cookie: string, bytes: Buffer, query = `?incidentId=${incidentId}`) => call("POST", `${base}/evidence${query}`, cookie, bytes, "image/png");
    code(await upload(ana.cookie, Buffer.from("<script>not an image</script>")), 422, "EVIDENCE_TYPE_INVALID");
    verdict = "INFECTED";
    code(await upload(ana.cookie, png), 422, "EVIDENCE_REJECTED");
    assert.equal(storage.objects.size, 0);
    verdict = "CLEAN";
    code(await upload(bea.cookie, png), 404, "RECORD_NOT_FOUND");
    const file = status(await upload(ana.cookie, png), 201);
    assert.equal(file.mime, "image/png");
    const content = status(await call("GET", `${base}/evidence/${file.id}/content`, ana.cookie), 200);
    assert.equal(Buffer.from(content.data, "base64").compare(png), 0);
    code(await call("GET", `${base}/evidence/${file.id}/content`, bea.cookie), 404, "RECORD_NOT_FOUND");
    assert.equal(storage.objects.size, 1);
    status(await call("DELETE", `${base}/incidents/${incidentId}`, ana.cookie), 200);
    assert.equal(storage.objects.size, 0, "deleting the record deletes its bytes");
    assert.equal(await prisma.incidentEvidence.count({ where: { organizationId: org } }), 0);
  });

  await t.test("withdrawing consent blocks new records but not reading or deleting", async () => {
    const created = status(await call("POST", `${base}/incidents`, bea.cookie, { kind: "otra" }), 201);
    const mine = status(await call("GET", `${consentBase}/me`, bea.cookie), 200);
    status(await call("POST", `${consentBase}/documents/${doc.id}/revoke`, bea.cookie, { grantId: mine[0].grantId }), 200);
    code(await call("POST", `${base}/alerts`, bea.cookie), 403, "CONSENT_REQUIRED");
    assert.equal(status(await call("GET", `${base}/incidents`, bea.cookie), 200).length, 1);
    status(await call("DELETE", `${base}/incidents/${created.id}`, bea.cookie), 200);
    status(await call("POST", `${base}/alerts`, ana.cookie), 201);
  });

  await t.test("support directory and aggregate need their own permissions; small groups are withheld", async () => {
    const resource = { title: "Recurso sintético", description: "Solo para pruebas" };
    code(await call("POST", `${base}/support`, ana.cookie, resource), 403, "FORBIDDEN");
    code(await call("POST", `${base}/support`, owner.cookie, { ...resource, url: "http://insecure.test" }), 400, "VALIDATION_ERROR");
    const added = status(await call("POST", `${base}/support`, owner.cookie, resource), 201);
    assert.equal(status(await call("GET", `${base}/support`, ana.cookie), 200).length, 1);
    status(await call("DELETE", `${base}/support/${added.id}`, owner.cookie), 200);
    status(await call("POST", `${base}/sus`, ana.cookie, { answers: [5, 1, 5, 1, 5, 1, 5, 1, 5, 1] }), 201);
    assert.equal(status(await call("GET", `${base}/sus/me`, ana.cookie), 200).score, 100);
    code(await call("GET", `${base}/research`, ana.cookie), 403, "FORBIDDEN");
    const summary = status(await call("GET", `${base}/research`, owner.cookie), 200);
    assert.equal(summary.susAverage, null);
    assert.equal(summary.incidents, null);
    status(await call("POST", `${base}/timings`, ana.cookie, { task: "alerta", seconds: 7 }), 201);
    code(await call("POST", `${base}/timings`, ana.cookie, { task: "otra", seconds: 7 }), 400, "VALIDATION_ERROR");
    assert.deepEqual(status(await call("GET", `${base}/research`, owner.cookie), 200).taskMedianSeconds, { alerta: null, evidencia: null, apoyo: null });
  });

  await t.test("ADR 037: an alert queues a test notice to the team's fixed contact; WhatsApp first, email as fallback, retried", async () => {
    const { processOneTestAlert, deliverTestAlerts } = await import("../src/modules/records/alert-delivery.js");
    const pending = () => prisma.simulatedAlert.findMany({ where: { deliveryStatus: { in: ["pending", "failed"] } } });
    // Nothing configured: the notice lands in the North inbox at once, and nothing is queued.
    const quiet = status(await call("POST", `${base}/alerts`, ana.cookie), 201);
    assert.deepEqual([quiet.deliveryStatus, quiet.deliveryChannel], ["sent", "north"]);
    assert.ok(quiet.deliverySentAt);
    for (const row of await pending()) await prisma.simulatedAlert.update({ where: { id: row.id }, data: { deliveryStatus: "none" } }); // earlier subtests

    process.env.ALERT_TEST_EMAIL_TO = "equipo@blackpolar.test";
    const before = messages.length;
    const alert = status(await call("POST", `${base}/alerts`, ana.cookie), 201);
    assert.equal(alert.deliveryStatus, "pending");
    await deliverTestAlerts();
    const sent = await prisma.simulatedAlert.findUniqueOrThrow({ where: { id: alert.id } });
    assert.deepEqual([sent.deliveryStatus, sent.deliveryChannel, sent.deliveryAttempts], ["sent", "email", 1]);
    const mail = messages.slice(before).join("\n").replace(/=\r?\n/g, "");
    assert.match(mail, /ana envi=C3=B3 una alerta discreta \d{1,2} [a-z]{3,4}\.? \d{4}, \d{2}:\d{2}/);
    assert.match(mail, /To: equipo@blackpolar\.test/);
    const listed = status(await call("GET", `${base}/alerts`, ana.cookie), 200).find((a: { id: string }) => a.id === alert.id);
    assert.equal(listed.deliveryChannel, "email");

    const calls: Array<{ to: string; template: string; parameters: string[] }> = [];
    const whatsapp = (ok: boolean) => ({ to: "50760000000", template: "alerta_prueba", provider: { sendDocument: async () => "", sendTemplate: async (input: { to: string; template: string; parameters: string[] }) => { calls.push(input); if (!ok) throw new Error("down"); return "wamid"; } } });
    const make = async () => (await prisma.simulatedAlert.create({ data: { organizationId: org, userId: ana.id } })).id;
    const first = await make();
    assert.equal(await processOneTestAlert(new Date(), { whatsapp: whatsapp(true), email: "equipo@blackpolar.test" }), true);
    assert.equal((await prisma.simulatedAlert.findUniqueOrThrow({ where: { id: first } })).deliveryChannel, "whatsapp");
    assert.equal(calls[0]!.parameters[0], "ana");
    const second = await make();
    await processOneTestAlert(new Date(), { whatsapp: whatsapp(false), email: "equipo@blackpolar.test" });
    assert.equal((await prisma.simulatedAlert.findUniqueOrThrow({ where: { id: second } })).deliveryChannel, "email", "WhatsApp down falls back to email");
    const third = await make();
    await processOneTestAlert(new Date(), { whatsapp: whatsapp(false) });
    const failed = await prisma.simulatedAlert.findUniqueOrThrow({ where: { id: third } });
    assert.deepEqual([failed.deliveryStatus, failed.deliveryAttempts], ["failed", 1]);
    assert.ok(failed.deliveryNextAttemptAt! > new Date(), "retried later, with backoff");
    const audit = await prisma.auditLog.findMany({ where: { organizationId: org, action: { startsWith: "record.alert.deliver" } } });
    assert.ok(audit.length >= 4);
    assert.ok(!JSON.stringify(audit).includes("equipo@") && !JSON.stringify(audit).includes("5076"), "audit carries no recipient");
    delete process.env.ALERT_TEST_EMAIL_TO;
    await prisma.simulatedAlert.update({ where: { id: third }, data: { deliveryStatus: "none" } });
  });
});
