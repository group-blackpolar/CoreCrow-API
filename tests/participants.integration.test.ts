import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SMTPServer } from "smtp-server";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

/** ADR 036 end to end against a dedicated *_test database. Synthetic data only. */
test("participants: passwordless device-bound sign-up through the service channel", { skip: !process.env.TEST_DATABASE_URL, timeout: 600_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL = "http://localhost:4000";
  process.env.BETTER_AUTH_SECRET = "isolated-tests-only-strong-secret-1234567890";
  process.env.TRUSTED_ORIGINS = "http://localhost:3000";
  process.env.SMTP_URL = "smtp://127.0.0.1:5552?ignoreTLS=true";
  process.env.MAIL_FROM = "accounts@blackpolar.test";
  process.env.SERVICE_AUTH_ENABLED = "true";
  process.env.SERVICE_AUTH_ENV = "local";

  const messages: string[] = [];
  const smtp = new SMTPServer({ disabledCommands: ["AUTH", "STARTTLS"], onData(stream, _s, cb) { let v = ""; stream.on("data", (d) => { v += d; }); stream.on("end", () => { messages.push(v); cb(); }); } });
  await new Promise<void>((resolve) => smtp.listen(5552, "127.0.0.1", resolve));
  const { buildApp } = await import("../src/app.js");
  const { prisma } = await import("../src/lib/database.js");
  const { serviceAdmin } = await import("../src/modules/service-auth/admin.js");
  const { resetLimiter } = await import("../src/modules/service-auth/limiter.js");
  const { audienceOf } = await import("../src/modules/service-auth/scopes.js");
  // @ts-expect-error plain ESM scripts without type declarations
  const { reconcileOrganization } = await import("../scripts/lib/provision-organization-core.mjs");
  // @ts-expect-error plain ESM scripts without type declarations
  const project1d = (await import("../scripts/organizations/project-1d.mjs")).default;
  const app = await buildApp({ logger: false });
  await app.ready();
  t.after(async () => { await app.close(); await prisma.$disconnect(); await new Promise<void>((resolve) => smtp.close(() => resolve())); });

  const prefix = randomUUID().slice(0, 8);
  const password = "Test-password-only-123!";
  let n = 0;
  type Method = "GET" | "POST";
  const call = (method: Method, url: string, headers: Record<string, string> = {}, payload?: unknown) =>
    app.inject({ method, url, remoteAddress: `127.0.${200 + Math.floor(n / 250)}.${(n++ % 250) + 1}`, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  type Res = Awaited<ReturnType<typeof call>>;
  const status = (response: Res, expected: number) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); return response.body ? response.json() : null; };
  const errorCode = (response: Res, expected: number, code: string) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); assert.equal(response.json().error.code, code, response.body); };

  const email = `${prefix}-owner@blackpolar.test`;
  const browser = { origin: "http://localhost:3000" };
  status(await call("POST", "/v1/auth/sign-up/email", browser, { email, password, name: "owner" }), 200);
  const verification = messages.at(-1)!.replace(/=\r?\n/g, "").match(/verification code is: (\d{6})/i)?.[1];
  status(await call("POST", "/v1/identity/verification/confirm", browser, { email, code: verification }), 200);
  const login = await call("POST", "/v1/auth/sign-in/email", browser, { email, password });
  const cookie = login.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`).join("; ");
  const org = status(await call("POST", "/v1/organizations", { ...browser, cookie }, { name: `P1D ${prefix}` }), 201).id as string;
  const bare = status(await call("POST", "/v1/organizations", { ...browser, cookie }, { name: `P1D bare ${prefix}` }), 201).id as string;
  await prisma.organizationGroup.create({ data: { organizationId: org, name: "participante" } });

  const scopes = ["participants:register", "session:validate", "session:revoke", "records:self:read", "client-ip:assert"];
  const bff = await serviceAdmin.create({ slug: `p1d-${prefix}`, name: "Synthetic BFF", environment: "local", scopes });
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  await serviceAdmin.addCredential({ serviceId: bff.id, kid: "k1", alg: "ES256", publicJwk: await exportJWK(publicKey), expiresAt: new Date(Date.now() + 86_400_000) });
  await serviceAdmin.grant({ serviceId: bff.id, organizationId: org, scopes });
  await serviceAdmin.grant({ serviceId: bff.id, organizationId: bare, scopes });
  const now = () => Math.floor(Date.now() / 1000);
  const jwt = () => new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer(bff.id).setSubject(bff.id).setAudience(audienceOf()).setJti(randomUUID()).setIssuedAt(now()).setExpirationTime(now() + 50).sign(privateKey);
  const token = status(await call("POST", "/v1/service/token", {}, { grant_type: "client_credentials", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: await jwt() }), 200).access_token as string;
  const auth = (handle?: string) => ({ authorization: `Bearer ${token}`, ...(handle ? { "x-delegated-session": handle } : {}) });
  const register = (body: Record<string, unknown>, organizationId = org) => call("POST", `/v1/service/organizations/${organizationId}/participants`, auth(), body);

  let handle = "";
  let userId = "";
  await t.test("signs up with a name and role; the handle is a working, long-lived delegated session", async () => {
    const created = status(await register({ name: "  Ana   Sintética ", role: "estudiante", ageRange: "18-24", gender: "prefiero-no-decir", clientIp: "198.51.100.7" }), 201);
    handle = created.handle; userId = created.user.id;
    assert.match(handle, /^p1ds_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.user.name, "Ana Sintética");
    assert.match(created.user.email, /^participante-[a-f0-9]{16}@/);
    assert.ok(new Date(created.absoluteExpiresAt).getTime() - Date.now() > 170 * 86_400_000);
    const me = status(await call("GET", "/v1/service/sessions/current", auth(handle)), 200);
    assert.deepEqual(me.organizations.map((o: { id: string; role: string }) => [o.id, o.role]), [[org, "MEMBER"]]);
    assert.deepEqual(status(await call("GET", `/v1/organizations/${org}/records/incidents`, auth(handle)), 200), []);
    const profile = await prisma.participantProfile.findUniqueOrThrow({ where: { userId } });
    assert.deepEqual([profile.role, profile.ageRange, profile.gender], ["estudiante", "18-24", "prefiero-no-decir"]);
    const membership = await prisma.membership.findFirstOrThrow({ where: { organizationId: org, userId }, include: { groupMemberships: { include: { group: true } } } });
    assert.deepEqual(membership.groupMemberships.map((g) => g.group.name), ["participante"]);
  });

  await t.test("the account has no credential and the audit carries no name or attribute", async () => {
    assert.equal(await prisma.account.count({ where: { userId } }), 0);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    assert.equal((await call("POST", "/v1/auth/sign-in/email", browser, { email: user.email, password })).statusCode, 401);
    const audit = await prisma.auditLog.findMany({ where: { organizationId: org, action: "records.participant.register" } });
    assert.equal(audit.length, 1);
    assert.ok(!/Ana|estudiante|18-24/.test(JSON.stringify(audit)));
  });

  await t.test("revoking the handle ends the account's only way in", async () => {
    status(await call("POST", "/v1/service/sessions/revoke", auth(handle)), 200);
    errorCode(await call("GET", "/v1/service/sessions/current", auth(handle)), 401, "DELEGATION_INVALID");
  });

  await t.test("refusals: bad input, no participant group, ungranted organization, flooding", async () => {
    errorCode(await register({ name: "x", role: "director" }), 400, "VALIDATION_ERROR");
    errorCode(await register({ name: "x", role: "otro", email: "a@b.c" }), 400, "VALIDATION_ERROR");
    errorCode(await register({ name: "   ", role: "otro" }), 400, "VALIDATION_ERROR");
    errorCode(await register({ name: "x", role: "otro" }, bare), 409, "PARTICIPANT_GROUP_MISSING");
    errorCode(await register({ name: "x", role: "otro" }, randomUUID()), 403, "SERVICE_ORG_NOT_GRANTED");
    errorCode(await call("POST", `/v1/service/organizations/${org}/participants`, { ...auth(), ...browser, cookie }, { name: "x", role: "otro" }), 403, "SERVICE_CHANNEL_NO_COOKIES");
    resetLimiter();
    for (let i = 0; i < 40; i += 1) status(await register({ name: `Bot ${i}`, role: "otro", clientIp: "203.0.113.9" }), 201);
    errorCode(await register({ name: "Bot 41", role: "otro", clientIp: "203.0.113.9" }), 429, "RATE_LIMITED");
    status(await register({ name: "Otra red", role: "profesor", clientIp: "203.0.113.10" }), 201);
  });

  await t.test("ADR 038: the metrics dashboard lists participants by code with counts and attributes, never content; services are refused", async () => {
    const fresh = status(await register({ name: "Con alerta", role: "administrativo", gender: "mujer", clientIp: "203.0.113.11" }), 201);
    await prisma.simulatedAlert.create({ data: { organizationId: org, userId: fresh.user.id, deliveryStatus: "sent", deliveryChannel: "email", deliverySentAt: new Date(Date.now() + 4000) } });
    // The pilot data exists only for an organization that publishes the pilot view: before it, and in any other organization, the API refuses.
    for (const target of [org, bare]) {
      errorCode(await call("GET", `/v1/organizations/${target}/records/metrics`, { ...browser, cookie }), 403, "FORBIDDEN");
      errorCode(await call("GET", `/v1/organizations/${target}/records/alerts/inbox`, { ...browser, cookie }), 403, "FORBIDDEN");
      errorCode(await call("POST", `/v1/organizations/${target}/records/metrics/export`, { ...browser, cookie }, { table: "summary", format: "csv" }), 403, "FORBIDDEN");
    }
    const orgSlug = (await prisma.organization.findUniqueOrThrow({ where: { id: org } })).slug;
    const viewsOnly = { organization: { slug: orgSlug, name: `P1D ${prefix}` }, panelPerSubcategory: project1d.panelPerSubcategory, categories: project1d.categories };
    await reconcileOrganization(async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await app.inject({ method: method as "GET", url: `/v1${path}`, remoteAddress: `127.0.${200 + Math.floor(n / 250)}.${(n++ % 250) + 1}`, headers: { ...browser, cookie, ...headers }, ...(body === undefined ? {} : { payload: body as object }) });
      if (response.statusCode >= 400) throw Object.assign(new Error(`${method} ${path} -> ${response.statusCode} ${response.body}`), { status: response.statusCode });
      return { json: response.body ? response.json() : null, etag: (response.headers.etag as string | undefined) ?? null };
    }, viewsOnly);
    errorCode(await call("GET", `/v1/organizations/${bare}/records/metrics`, { ...browser, cookie }), 403, "FORBIDDEN");
    const metrics = status(await call("GET", `/v1/organizations/${org}/records/metrics`, { ...browser, cookie }), 200);
    assert.equal(metrics.totals.participants, 43);
    assert.equal(metrics.totals.registeredPublicly, 43);
    assert.equal(metrics.participants[0].code, "P-001");
    assert.equal(metrics.participants[0].name, "Ana Sintética");
    assert.deepEqual([metrics.participants[0].role, metrics.participants[0].ageRange], ["estudiante", "18-24"]);
    const row = metrics.participants.find((p: { name: string }) => p.name === "Con alerta");
    assert.deepEqual([row.alerts, row.alertsDelivered, row.consent], [1, 1, "NONE"]);
    assert.equal(metrics.byRole.estudiante, 1);
    assert.equal(metrics.byGender.mujer, 1);
    assert.equal(metrics.alertsByChannel.email, 1);
    assert.ok(metrics.medianAlertDeliverySeconds >= 3);
    assert.ok(metrics.audit.some((a: { action: string; actor: string | null }) => a.action === "records.participant.register" && /^P-\d{3}$/.test(a.actor ?? "")));
    assert.ok(!JSON.stringify(metrics.audit).includes("Ana"), "the audit shows codes, not names");
    errorCode(await call("GET", `/v1/organizations/${org}/records/metrics`, auth(fresh.handle)), 403, "SERVICE_NOT_ALLOWED");
    assert.equal(await prisma.auditLog.count({ where: { organizationId: org, action: "record.metrics.view" } }), 1);
    // The alert inbox: who sent each alert and when, newest first; audited; not open to services.
    const inbox = status(await call("GET", `/v1/organizations/${org}/records/alerts/inbox`, { ...browser, cookie }), 200);
    assert.deepEqual([inbox[0].name, inbox[0].role, inbox[0].deliveryChannel], ["Con alerta", "administrativo", "email"]);
    assert.match(inbox[0].code, /^P-\d{3}$/);
    errorCode(await call("GET", `/v1/organizations/${org}/records/alerts/inbox`, auth(fresh.handle)), 403, "SERVICE_NOT_ALLOWED");
    assert.equal(await prisma.auditLog.count({ where: { organizationId: org, action: "record.alerts.inbox.view" } }), 1);
    const exp = (body: Record<string, unknown>) => call("POST", `/v1/organizations/${org}/records/metrics/export`, { ...browser, cookie }, body);
    const csv = status(await exp({ table: "participants", format: "csv" }), 200);
    const text = Buffer.from(csv.contentBase64, "base64").toString("utf8");
    assert.match(text.split("\r\n")[0]!, /^\uFEFFCódigo,Rol,Edad/);
    assert.ok(!text.includes("Ana Sintética"), "pseudonymous by default");
    assert.equal(csv.rows, 43);
    const named = Buffer.from(status(await exp({ table: "participants", format: "csv", names: true }), 200).contentBase64, "base64").toString("utf8");
    assert.ok(named.includes("Ana Sintética"));
    const xlsx = status(await exp({ table: "summary", format: "xlsx" }), 200);
    assert.equal(Buffer.from(xlsx.contentBase64, "base64").subarray(0, 2).toString(), "PK");
    assert.match(xlsx.filename, /^project-1d-resumen-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const exports = await prisma.auditLog.findMany({ where: { organizationId: org, action: "record.metrics.export" } });
    assert.deepEqual(exports.map((e) => (e.metadata as { names: boolean }).names).sort(), [false, false, true]);
  });
});
