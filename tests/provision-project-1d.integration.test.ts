import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SMTPServer } from "smtp-server";

/** Declarative organization provisioning (Project-1D definition (groups)) through the normal API: idempotent, restricted, isolated. */
test("provision-organization: Project-1D pilot is created once with least-privilege groups, idempotently, restricted to its owner", { skip: !process.env.TEST_DATABASE_URL, timeout: 300_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL = "http://localhost:4000";
  process.env.BETTER_AUTH_SECRET = "isolated-tests-only-strong-secret-1234567890";
  process.env.TRUSTED_ORIGINS = "http://localhost:3000";
  process.env.SMTP_URL = "smtp://127.0.0.1:5549?ignoreTLS=true";
  process.env.MAIL_FROM = "accounts@blackpolar.test";

  const messages: string[] = [];
  const smtp = new SMTPServer({ disabledCommands: ["AUTH", "STARTTLS"], onData(stream, _s, cb) { let v = ""; stream.on("data", (d) => { v += d; }); stream.on("end", () => { messages.push(v); cb(); }); } });
  await new Promise<void>((resolve) => smtp.listen(5549, "127.0.0.1", resolve));
  const { buildApp } = await import("../src/app.js");
  const { prisma } = await import("../src/lib/database.js");
  const app = await buildApp({ logger: false });
  await app.ready();
  t.after(async () => { await app.close(); await prisma.$disconnect(); await new Promise<void>((resolve) => smtp.close(() => resolve())); });
  // @ts-expect-error plain ESM scripts without type declarations
  const { reconcileOrganization } = await import("../scripts/lib/provision-organization-core.mjs");
  // @ts-expect-error plain ESM scripts without type declarations
  const definition = (await import("../scripts/organizations/project-1d.mjs")).default;

  const prefix = randomUUID().slice(0, 8);
  const password = "Test-password-only-123!";
  let n = 0;
  type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  const call = (method: Method, url: string, cookie?: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, remoteAddress: `127.0.${160 + Math.floor(n / 250)}.${(n++ % 250) + 1}`, headers: { origin: "http://localhost:3000", ...headers, ...(cookie ? { cookie } : {}) }, ...(payload === undefined ? {} : { payload: payload as object }) });
  type Res = Awaited<ReturnType<typeof call>>;
  const status = (response: Res, expected: number) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); return response.json(); };
  async function account(label: string) {
    const email = `${prefix}-${label}@blackpolar.test`;
    status(await call("POST", "/v1/auth/sign-up/email", undefined, { email, password, name: label }), 200);
    const code = messages.at(-1)!.replace(/=\r?\n/g, "").match(/verification code is: (\d{6})/i)?.[1];
    status(await call("POST", "/v1/identity/verification/confirm", undefined, { email, code }), 200);
    const login = await call("POST", "/v1/auth/sign-in/email", undefined, { email, password });
    status(login, 200);
    return { cookie: login.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`).join("; ") };
  }

  const owner = await account("owner");
  const stranger = await account("stranger");
  const as = (cookie: string) => async (method: Method, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await call(method, `/v1${path}`, cookie, body, headers);
    if (response.statusCode >= 400) throw Object.assign(new Error(`${method} ${path} -> ${response.statusCode} ${response.body}`), { status: response.statusCode });
    return { json: response.body ? response.json() : null, etag: (response.headers.etag as string | undefined) ?? null };
  };
  const slug = `project-1d-${prefix}`;
  const def = { ...definition, organization: { ...definition.organization, slug } };
  const groups = async (organizationId: string) => status(await call("GET", `/v1/organizations/${organizationId}/groups`, owner.cookie), 200) as Array<{ id: string; name: string; permissions: string[]; memberUserIds: string[] }>;
  let organizationId = "";

  await t.test("first run creates the organization and three groups with exactly the declared permissions", async () => {
    const first = await reconcileOrganization(as(owner.cookie), def);
    organizationId = first.organizationId;
    assert.equal(first.organizationCreated, true);
    assert.equal(first.groupsCreated, 3);
    assert.equal(first.groupPermissionsGranted, 4);
    const byName = Object.fromEntries((await groups(organizationId)).map((g) => [g.name, g.permissions.sort()]));
    assert.deepEqual(byName, {
      "participante": [],
      "coordinación": ["consents.documents.manage", "consents.documents.read", "consents.status.read"],
      "investigación": ["consents.summary.read"],
    });
    assert.ok(!Object.values(byName).flat().includes("consents.documents.publish"), "publishing stays with OWNER/ADMIN");
  });

  await t.test("ADR 038: the pilot metrics and alert inbox are this organization's own views, seen by OWNER only", async () => {
    const navigation = status(await call("GET", `/v1/organizations/${organizationId}/navigation`, owner.cookie), 200);
    const pilot = (navigation.categories ?? navigation).find((c: { slug: string }) => c.slug === "piloto");
    assert.deepEqual(pilot.subcategories.map((s: { slug: string }) => s.slug), ["metricas", "alertas"]);
    const panels = await prisma.northPanel.findMany({ where: { organizationId, subcategory: { slug: { in: ["metricas", "alertas"] } } }, include: { audienceRoles: true } });
    assert.equal(panels.length, 2);
    assert.ok(panels.every((p) => p.status === "PUBLISHED" && p.audienceType === "ROLES" && p.audienceRoles.map((r) => r.role).join() === "OWNER"));
    status(await call("GET", `/v1/organizations/${organizationId}/records/metrics`, owner.cookie), 200);
    status(await call("GET", `/v1/organizations/${organizationId}/records/alerts/inbox`, owner.cookie), 200);
  });

  await t.test("second run changes nothing", async () => {
    const again = await reconcileOrganization(as(owner.cookie), def);
    assert.deepEqual([again.organizationCreated, again.groupsCreated, again.groupPermissionsGranted, again.panelsSeeded], [false, 0, 0, 0]);
    assert.equal(await prisma.organization.count({ where: { slug } }), 1);
    assert.equal((await groups(organizationId)).length, 3);
  });

  await t.test("a removed declared permission is restored; an extra grant is left alone", async () => {
    const all = await groups(organizationId);
    const research = all.find((g) => g.name === "investigación")!;
    const coordination = all.find((g) => g.name === "coordinación")!;
    status(await call("DELETE", `/v1/organizations/${organizationId}/groups/${research.id}/permissions/consents.summary.read`, owner.cookie), 200);
    status(await call("POST", `/v1/organizations/${organizationId}/groups/${coordination.id}/permissions`, owner.cookie, { permission: "consents.summary.read" }), 201);
    const fixed = await reconcileOrganization(as(owner.cookie), def);
    assert.equal(fixed.groupPermissionsGranted, 1);
    const after = await groups(organizationId);
    assert.deepEqual(after.find((g) => g.name === "investigación")!.permissions, ["consents.summary.read"]);
    assert.ok(after.find((g) => g.name === "coordinación")!.permissions.includes("consents.summary.read"));
  });

  await t.test("restricted and isolated: only the owner is a member; no group has members; another account sees nothing", async () => {
    assert.equal(await prisma.membership.count({ where: { organizationId } }), 1);
    assert.ok((await groups(organizationId)).every((g) => g.memberUserIds.length === 0));
    status(await call("GET", `/v1/organizations/${organizationId}/groups`, stranger.cookie), 404);
    await assert.rejects(reconcileOrganization(as(stranger.cookie), def), /409|403|404/);
  });
});
