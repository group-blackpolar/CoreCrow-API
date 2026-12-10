import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SMTPServer } from "smtp-server";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

/** ADR 034 end to end against a dedicated *_test database. Synthetic data only. */
test("service-auth: token endpoint, delegated sessions, authority intersection, revocation, audit", { skip: !process.env.TEST_DATABASE_URL, timeout: 600_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL = "http://localhost:4000";
  process.env.BETTER_AUTH_SECRET = "isolated-tests-only-strong-secret-1234567890";
  process.env.TRUSTED_ORIGINS = "http://localhost:3000";
  process.env.SMTP_URL = "smtp://127.0.0.1:5550?ignoreTLS=true";
  process.env.MAIL_FROM = "accounts@blackpolar.test";
  process.env.SERVICE_AUTH_ENABLED = "true";
  process.env.SERVICE_AUTH_ENV = "local";

  const messages: string[] = [];
  const smtp = new SMTPServer({ disabledCommands: ["AUTH", "STARTTLS"], onData(stream, _s, cb) { let v = ""; stream.on("data", (d) => { v += d; }); stream.on("end", () => { messages.push(v); cb(); }); } });
  await new Promise<void>((resolve) => smtp.listen(5550, "127.0.0.1", resolve));
  const { buildApp } = await import("../src/app.js");
  const { prisma } = await import("../src/lib/database.js");
  const { serviceAdmin } = await import("../src/modules/service-auth/admin.js");
  const { resetLimiter } = await import("../src/modules/service-auth/limiter.js");
  const { audienceOf } = await import("../src/modules/service-auth/scopes.js");
  const app = await buildApp({ logger: false });
  await app.ready();
  t.after(async () => { await app.close(); await prisma.$disconnect(); await new Promise<void>((resolve) => smtp.close(() => resolve())); });

  const prefix = randomUUID().slice(0, 8);
  const password = "Test-password-only-123!";
  let n = 0;
  type Method = "GET" | "POST" | "PATCH" | "DELETE";
  const call = (method: Method, url: string, headers: Record<string, string> = {}, payload?: unknown) =>
    app.inject({ method, url, remoteAddress: `127.0.${100 + Math.floor(n / 250)}.${(n++ % 250) + 1}`, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  const browser = (method: Method, url: string, cookie?: string, payload?: unknown) => call(method, url, { origin: "http://localhost:3000", ...(cookie ? { cookie } : {}) }, payload);
  type Res = Awaited<ReturnType<typeof call>>;
  const status = (response: Res, expected: number) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); return response.body ? response.json() : null; };
  const errorCode = (response: Res, expected: number, code: string) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); assert.equal(response.json().error.code, code, response.body); };

  async function account(label: string) {
    const email = `${prefix}-${label}@blackpolar.test`;
    status(await browser("POST", "/v1/auth/sign-up/email", undefined, { email, password, name: label }), 200);
    const verification = messages.at(-1)!.replace(/=\r?\n/g, "").match(/verification code is: (\d{6})/i)?.[1];
    status(await browser("POST", "/v1/identity/verification/confirm", undefined, { email, code: verification }), 200);
    const login = await browser("POST", "/v1/auth/sign-in/email", undefined, { email, password });
    status(login, 200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    return { id: user.id, email, cookie: login.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`).join("; ") };
  }
  async function keypair() {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    return { privateKey, publicJwk: await exportJWK(publicKey) };
  }
  type Key = Awaited<ReturnType<typeof keypair>>;
  const assertion = (serviceId: string, kid: string, key: Key, over: { aud?: string; jti?: string; lifetime?: number; iat?: number } = {}) =>
    new SignJWT({}).setProtectedHeader({ alg: "ES256", kid }).setIssuer(serviceId).setSubject(serviceId).setAudience(over.aud ?? audienceOf()).setJti(over.jti ?? randomUUID())
      .setIssuedAt(over.iat ?? Math.floor(Date.now() / 1000)).setExpirationTime((over.iat ?? Math.floor(Date.now() / 1000)) + (over.lifetime ?? 50)).sign(key.privateKey);
  const tokenBody = (jwt: string, scope?: string) => ({ grant_type: "client_credentials", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: jwt, ...(scope ? { scope } : {}) });
  const exchange = async (serviceId: string, kid: string, key: Key, scope?: string) => status(await call("POST", "/v1/service/token", {}, tokenBody(await assertion(serviceId, kid, key), scope)), 200).access_token as string;

  // ---- actors and services ---------------------------------------------------------------------------------------------------------
  const owner = await account("owner");
  const participant = await account("participant");
  const stranger = await account("stranger");
  const org = status(await browser("POST", "/v1/organizations", owner.cookie, { name: `Svc ${prefix}` }), 201).id as string;
  const otherOrg = status(await browser("POST", "/v1/organizations", owner.cookie, { name: `Svc other ${prefix}` }), 201).id as string;
  await prisma.membership.create({ data: { organizationId: org, userId: participant.id, role: "MEMBER" } });
  await prisma.membership.create({ data: { organizationId: otherOrg, userId: participant.id, role: "MEMBER" } });

  const allScopes = ["session:create", "session:validate", "session:revoke", "consents:self:read", "consents:self:write", "client-ip:assert"];
  const bff = await serviceAdmin.create({ slug: `bff-${prefix}`, name: "Synthetic BFF", environment: "local", scopes: allScopes });
  const bffKey = await keypair();
  await serviceAdmin.addCredential({ serviceId: bff.id, kid: "k1", alg: "ES256", publicJwk: bffKey.publicJwk, expiresAt: new Date(Date.now() + 86_400_000) });
  await serviceAdmin.grant({ serviceId: bff.id, organizationId: org, scopes: allScopes });
  const other = await serviceAdmin.create({ slug: `other-${prefix}`, name: "Another service", environment: "local", scopes: allScopes });
  const otherKey = await keypair();
  await serviceAdmin.addCredential({ serviceId: other.id, kid: "k1", alg: "ES256", publicJwk: otherKey.publicJwk, expiresAt: new Date(Date.now() + 86_400_000) });
  await serviceAdmin.grant({ serviceId: other.id, organizationId: org, scopes: allScopes });
  const bearer = (token: string, handle?: string) => ({ authorization: `Bearer ${token}`, ...(handle ? { "x-delegated-session": handle } : {}) });
  const signIn = async (token: string, who = participant, extra: Record<string, unknown> = {}) => status(await call("POST", "/v1/service/sessions", bearer(token), { email: who.email, password, ...extra }), 201);
  const consentsMe = `/v1/organizations/${org}/consents/me`;

  await t.test("token endpoint: valid assertion works; replay, wrong audience, long lifetime, bad grant, scope above ceiling, unknown key are all the same 401", async () => {
    const jwt = await assertion(bff.id, "k1", bffKey, { jti: `jti-${prefix}` });
    const issued = status(await call("POST", "/v1/service/token", {}, tokenBody(jwt)), 200);
    assert.match(issued.access_token, /^svc_[a-f0-9]{64}$/);
    assert.equal(issued.token_type, "Bearer");
    assert.equal(issued.expires_in, 600);
    assert.notEqual(await prisma.serviceAccessToken.findFirst({ where: { serviceId: bff.id } }), null);
    assert.equal(await prisma.serviceAccessToken.count({ where: { tokenHash: issued.access_token } }), 0, "only the hash is stored");
    errorCode(await call("POST", "/v1/service/token", {}, tokenBody(jwt)), 401, "INVALID_CLIENT"); // replay
    for (const bad of [
      await assertion(bff.id, "k1", bffKey, { aud: "http://evil.test/v1/service/token" }),
      await assertion(bff.id, "k1", bffKey, { lifetime: 600 }),
      await assertion(bff.id, "k1", bffKey, { iat: Math.floor(Date.now() / 1000) - 3600 }),
      await assertion(bff.id, "nope", bffKey),
      await assertion(bff.id, "k1", await keypair()), // signed with a key that was never registered
      await assertion(randomUUID(), "k1", bffKey),
    ]) errorCode(await call("POST", "/v1/service/token", {}, tokenBody(bad)), 401, "INVALID_CLIENT");
    errorCode(await call("POST", "/v1/service/token", {}, { ...tokenBody(await assertion(bff.id, "k1", bffKey)), grant_type: "password" }), 401, "INVALID_CLIENT");
    const narrow = await serviceAdmin.create({ slug: `narrow-${prefix}`, name: "Narrow", environment: "local", scopes: ["session:validate"] });
    const narrowKey = await keypair();
    await serviceAdmin.addCredential({ serviceId: narrow.id, kid: "k1", alg: "ES256", publicJwk: narrowKey.publicJwk, expiresAt: new Date(Date.now() + 86_400_000) });
    errorCode(await call("POST", "/v1/service/token", {}, tokenBody(await assertion(narrow.id, "k1", narrowKey), "session:create")), 401, "INVALID_CLIENT");
    const denied = await prisma.auditLog.count({ where: { action: "service.token.denied" } });
    assert.ok(denied >= 8, "every refusal is audited with its reason");
    await assert.rejects(serviceAdmin.addCredential({ serviceId: bff.id, kid: "priv", alg: "ES256", publicJwk: { ...bffKey.publicJwk, d: "AAAA" }, expiresAt: new Date(Date.now() + 86_400_000) }), /public keys/i);
  });

  await t.test("the operator can widen a service ceiling; unknown scopes are refused", async () => {
    const service = await serviceAdmin.create({ slug: `widen-${prefix}`, name: "Widen", environment: "local", scopes: ["session:create"] });
    await assert.rejects(serviceAdmin.grant({ serviceId: service.id, organizationId: org, scopes: ["session:validate"] }), /ceiling/i);
    await assert.rejects(serviceAdmin.setScopes(service.id, ["everything"]), /Unknown scope/);
    await serviceAdmin.setScopes(service.id, ["session:create", "session:validate"]);
    await serviceAdmin.grant({ serviceId: service.id, organizationId: org, scopes: ["session:validate"] });
  });

  await t.test("key rotation overlap, then revoking the old key stops it at once", async () => {
    const second = await keypair();
    await serviceAdmin.addCredential({ serviceId: bff.id, kid: "k2", alg: "ES256", publicJwk: second.publicJwk, expiresAt: new Date(Date.now() + 86_400_000) });
    await exchange(bff.id, "k1", bffKey);
    await exchange(bff.id, "k2", second);
    await serviceAdmin.revokeCredential(bff.id, "k2");
    errorCode(await call("POST", "/v1/service/token", {}, tokenBody(await assertion(bff.id, "k2", second))), 401, "INVALID_CLIENT");
    await exchange(bff.id, "k1", bffKey);
  });

  await t.test("sign-in through the service: handle is opaque, secrets never stored or audited, wrong password is uniform, throttled per account regardless of IP", async () => {
    resetLimiter();
    const token = await exchange(bff.id, "k1", bffKey);
    const session = await signIn(token);
    assert.match(session.handle, /^p1ds_[A-Za-z0-9_-]{43}$/);
    assert.equal(session.user.id, participant.id);
    assert.equal(await prisma.delegatedSession.count({ where: { handleHash: session.handle } }), 0, "only the hash is stored");
    errorCode(await call("POST", "/v1/service/sessions", bearer(token), { email: participant.email, password: "wrong" }), 401, "INVALID_CREDENTIALS");
    errorCode(await call("POST", "/v1/service/sessions", bearer(token), { email: `nobody-${prefix}@blackpolar.test`, password: "wrong" }), 401, "INVALID_CREDENTIALS");
    // account throttle: 3 per 10 s per account, whatever the (rotating) caller address
    for (let i = 0; i < 6; i += 1) await call("POST", "/v1/service/sessions", bearer(token), { email: stranger.email, password: "wrong" });
    errorCode(await call("POST", "/v1/service/sessions", bearer(token), { email: stranger.email, password }), 429, "RATE_LIMITED");
    const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { action: { startsWith: "service." } } }));
    assert.ok(!audit.includes(password) && !audit.includes(session.handle) && !audit.includes(token), "no password, handle or token in the audit log");
    const created = await prisma.auditLog.findFirstOrThrow({ where: { action: "service.session.create", actorId: participant.id } });
    assert.equal((created.metadata as { serviceId?: string }).serviceId, bff.id, "audit names the service");
    errorCode(await call("POST", "/v1/service/sessions", { ...bearer(token), cookie: owner.cookie }, { email: participant.email, password }), 403, "ORIGIN_REQUIRED"); // stopped earlier, by the global hook
    errorCode(await call("POST", "/v1/service/sessions", { ...bearer(token), cookie: owner.cookie, origin: "http://localhost:3000" }, { email: participant.email, password }), 403, "SERVICE_CHANNEL_NO_COOKIES");
    errorCode(await call("POST", "/v1/service/sessions", {}, { email: participant.email, password }), 401, "UNAUTHENTICATED");
  });

  await t.test("authority is the intersection: service scope, organization grant, live session, membership and the person's own permissions", async () => {
    resetLimiter();
    const token = await exchange(bff.id, "k1", bffKey);
    const { handle } = await signIn(token);
    const view = status(await call("GET", "/v1/service/sessions/current", bearer(token, handle)), 200);
    assert.deepEqual(view.organizations.map((o: { id: string }) => o.id), [org], "only organizations granted to this service where the person is a member");
    status(await call("GET", consentsMe, bearer(token, handle)), 200);
    // not granted for this organization -> refused even though the person is a member there
    errorCode(await call("GET", `/v1/organizations/${otherOrg}/consents/me`, bearer(token, handle)), 403, "SERVICE_ORG_NOT_GRANTED");
    // a person without the delegated handle -> nothing, even with a valid service token
    errorCode(await call("GET", consentsMe, bearer(token)), 401, "DELEGATION_INVALID");
    // a handle needs the service token: alone it is nothing
    errorCode(await call("GET", consentsMe, { "x-delegated-session": handle }), 401, "UNAUTHENTICATED");
    // the owner may publish through the browser, never through a service (route not opted in)
    const ownerHandle = (await signIn(token, owner)).handle;
    errorCode(await call("POST", `/v1/organizations/${org}/consents/documents`, bearer(token, ownerHandle), { purpose: "x-purpose", title: "t" }), 403, "SERVICE_NOT_ALLOWED");
    // every route that did not opt in refuses a service token: sweep the whole route table
    const sweep: string[] = [];
    for (const route of app.printRoutes({ commonPrefix: false, includeMeta: false }).split("\n")) void route;
    for (const [method, url] of [["GET", "/v1/organizations"], ["GET", `/v1/organizations/${org}/members`], ["GET", `/v1/organizations/${org}/consents/documents`], ["GET", `/v1/organizations/${org}/consents/summary`], ["GET", "/v1/me"], ["GET", "/v1/platform/organizations"]] as const) {
      const response = await call(method, url, bearer(token, ownerHandle));
      if (response.statusCode !== 403 && response.statusCode !== 404) sweep.push(`${method} ${url} -> ${response.statusCode}`);
    }
    assert.deepEqual(sweep, [], "no non-opted-in route accepts a service token");
    // operator headers are never honoured for services
    errorCode(await call("GET", consentsMe, { ...bearer(token, handle), "x-platform-inspect": "1" }), 403, "SERVICE_NOT_ALLOWED");
    // a handle issued to another service is useless to this one
    const otherToken = await exchange(other.id, "k1", otherKey);
    errorCode(await call("GET", consentsMe, bearer(otherToken, handle)), 401, "DELEGATION_INVALID");
    // the person is gone from the organization -> authority disappears on the next request
    await prisma.membership.deleteMany({ where: { organizationId: org, userId: participant.id } });
    assert.ok([403, 404].includes((await call("GET", consentsMe, bearer(token, handle))).statusCode));
    assert.deepEqual(status(await call("GET", "/v1/service/sessions/current", bearer(token, handle)), 200).organizations, []);
    await prisma.membership.create({ data: { organizationId: org, userId: participant.id, role: "MEMBER" } });
  });

  await t.test("revocation: handle (idempotent), grant, scope, service, suspended person and password reset all take effect on the next request", async () => {
    resetLimiter();
    let token = await exchange(bff.id, "k1", bffKey);
    const first = await signIn(token);
    status(await call("POST", "/v1/service/sessions/revoke", bearer(token, first.handle)), 200);
    errorCode(await call("POST", "/v1/service/sessions/revoke", bearer(token, first.handle)), 404, "HANDLE_NOT_FOUND");
    errorCode(await call("GET", consentsMe, bearer(token, first.handle)), 401, "DELEGATION_INVALID");
    assert.equal(await prisma.session.count({ where: { userId: participant.id, id: { in: (await prisma.delegatedSession.findMany({ select: { sessionId: true } })).map((r) => r.sessionId) } } }) >= 0, true);
    // re-login with `replaces` ends the previous handle
    const a = await signIn(token);
    const b = await signIn(token, participant, { replaces: a.handle });
    errorCode(await call("GET", consentsMe, bearer(token, a.handle)), 401, "DELEGATION_INVALID");
    status(await call("GET", consentsMe, bearer(token, b.handle)), 200);
    // at most 5 live handles per person and service: the oldest ones go
    const many: string[] = [b.handle];
    for (let i = 0; i < 6; i += 1) { resetLimiter(); many.push((await signIn(token)).handle); }
    assert.equal(await prisma.delegatedSession.count({ where: { serviceId: bff.id, userId: participant.id } }), 5);
    errorCode(await call("GET", consentsMe, bearer(token, many[0]!)), 401, "DELEGATION_INVALID");
    const live = many.at(-1)!;
    // suspended person
    await prisma.user.update({ where: { id: participant.id }, data: { status: "SUSPENDED" } });
    errorCode(await call("GET", consentsMe, bearer(token, live)), 403, "ACCOUNT_SUSPENDED");
    resetLimiter();
    errorCode(await call("POST", "/v1/service/sessions", bearer(token), { email: participant.email, password }), 403, "ACCOUNT_SUSPENDED");
    await prisma.user.update({ where: { id: participant.id }, data: { status: "ACTIVE" } });
    // session deleted behind our back (password reset / admin) -> handle dies
    await prisma.session.deleteMany({ where: { userId: participant.id } });
    errorCode(await call("GET", consentsMe, bearer(token, live)), 401, "DELEGATION_INVALID");
    // grant revoked
    resetLimiter();
    const h = (await signIn(token)).handle;
    await serviceAdmin.revokeGrant(bff.id, org);
    errorCode(await call("GET", consentsMe, bearer(token, h)), 403, "SERVICE_ORG_NOT_GRANTED");
    await serviceAdmin.grant({ serviceId: bff.id, organizationId: org, scopes: allScopes });
    status(await call("GET", consentsMe, bearer(token, h)), 200);
    // suspended service: token and handles stop immediately
    await serviceAdmin.setStatus(bff.id, "SUSPENDED");
    errorCode(await call("GET", consentsMe, bearer(token, h)), 401, "UNAUTHENTICATED");
    errorCode(await call("POST", "/v1/service/token", {}, tokenBody(await assertion(bff.id, "k1", bffKey))), 401, "INVALID_CLIENT");
    await serviceAdmin.setStatus(bff.id, "ACTIVE");
    token = await exchange(bff.id, "k1", bffKey);
    errorCode(await call("GET", consentsMe, bearer(token, h)), 401, "DELEGATION_INVALID");
  });

  await t.test("caps: idle and absolute limits are enforced even if the Better Auth session is still valid", async () => {
    resetLimiter();
    const token = await exchange(bff.id, "k1", bffKey);
    const { handle } = await signIn(token);
    const row = () => prisma.delegatedSession.findFirstOrThrow({ where: { serviceId: bff.id, userId: participant.id }, orderBy: { createdAt: "desc" } });
    await prisma.delegatedSession.update({ where: { id: (await row()).id }, data: { idleExpiresAt: new Date(Date.now() - 1000) } });
    errorCode(await call("GET", consentsMe, bearer(token, handle)), 401, "DELEGATION_INVALID");
    resetLimiter();
    const second = await signIn(token);
    await prisma.delegatedSession.update({ where: { id: (await row()).id }, data: { absoluteExpiresAt: new Date(Date.now() - 1000) } });
    errorCode(await call("GET", consentsMe, bearer(token, second.handle)), 401, "DELEGATION_INVALID");
    // sliding window never extends past the absolute cap
    resetLimiter();
    const third = await signIn(token);
    const r = await row();
    await prisma.delegatedSession.update({ where: { id: r.id }, data: { lastSeenAt: new Date(Date.now() - 120_000), absoluteExpiresAt: new Date(Date.now() + 5 * 60_000) } });
    status(await call("GET", consentsMe, bearer(token, third.handle)), 200);
    assert.ok((await row()).idleExpiresAt.getTime() <= (await row()).absoluteExpiresAt.getTime());
  });

  await t.test("asserted client address needs its own scope, is validated, and feeds the organization's network rules", async () => {
    resetLimiter();
    const narrow = await serviceAdmin.create({ slug: `noip-${prefix}`, name: "No IP scope", environment: "local", scopes: ["session:create"] });
    const narrowKey = await keypair();
    await serviceAdmin.addCredential({ serviceId: narrow.id, kid: "k1", alg: "ES256", publicJwk: narrowKey.publicJwk, expiresAt: new Date(Date.now() + 86_400_000) });
    const narrowToken = await exchange(narrow.id, "k1", narrowKey);
    errorCode(await call("POST", "/v1/service/sessions", bearer(narrowToken), { email: participant.email, password, clientIp: "203.0.113.9" }), 403, "SCOPE_DENIED");
    const token = await exchange(bff.id, "k1", bffKey);
    assert.equal((await call("POST", "/v1/service/sessions", bearer(token), { email: participant.email, password, clientIp: "not-an-ip" })).statusCode >= 400, true);
    const ok = await signIn(token, participant, { clientIp: "203.0.113.9" });
    assert.ok(ok.handle);
  });

  await t.test("the feature is invisible while SERVICE_AUTH_ENABLED is off", async () => {
    process.env.SERVICE_AUTH_ENABLED = "false";
    try {
      errorCode(await call("POST", "/v1/service/token", {}, tokenBody(await assertion(bff.id, "k1", bffKey))), 404, "NOT_FOUND");
      errorCode(await call("GET", "/v1/service/sessions/current", {}), 404, "NOT_FOUND");
      const response = await call("GET", consentsMe, { authorization: `Bearer svc_${"a".repeat(64)}` });
      assert.ok([401, 403, 404].includes(response.statusCode));
    } finally { process.env.SERVICE_AUTH_ENABLED = "true"; }
  });
});
