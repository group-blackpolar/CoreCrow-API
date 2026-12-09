import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { SMTPServer } from "smtp-server";

/** ADR 033 end to end against a dedicated *_test database: lifecycle, state rules, revocation exceptions, isolation, concurrency, DB guarantees. */
test("consents: lifecycle, effective state, revocation, isolation, concurrency and database guarantees", { skip: !process.env.TEST_DATABASE_URL, timeout: 600_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL = "http://localhost:4000";
  process.env.BETTER_AUTH_SECRET = "isolated-tests-only-strong-secret-1234567890";
  process.env.TRUSTED_ORIGINS = "http://localhost:3000";
  process.env.SMTP_URL = "smtp://127.0.0.1:5547?ignoreTLS=true";
  process.env.MAIL_FROM = "accounts@blackpolar.test";

  const messages: string[] = [];
  const smtp = new SMTPServer({ disabledCommands: ["AUTH", "STARTTLS"], onData(stream, _s, cb) { let v = ""; stream.on("data", (d) => { v += d; }); stream.on("end", () => { messages.push(v); cb(); }); } });
  await new Promise<void>((resolve) => smtp.listen(5547, "127.0.0.1", resolve));
  const { buildApp } = await import("../src/app.js");
  const { prisma } = await import("../src/lib/database.js");
  const { consents } = await import("../src/modules/consents/service.js");
  const { transaction } = await import("../src/shared/transaction.js");
  const { DomainError } = await import("../src/shared/errors.js");
  const app = await buildApp({ logger: false });
  await app.ready();
  t.after(async () => { await app.close(); await prisma.$disconnect(); await new Promise<void>((resolve) => smtp.close(() => resolve())); });

  const prefix = randomUUID().slice(0, 8);
  const password = "Test-password-only-123!";
  let n = 0;
  type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  const call = (method: Method, url: string, cookie?: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, remoteAddress: `127.0.${160 + Math.floor(n / 250)}.${(n++ % 250) + 1}`, headers: { origin: "http://localhost:3000", ...(cookie ? { cookie } : {}), ...headers }, ...(payload === undefined ? {} : { payload: payload as object }) });
  type Res = Awaited<ReturnType<typeof call>>;
  const ok = (response: Res, expected: number) => { assert.equal(response.statusCode, expected, `${response.statusCode}: ${response.body}`); return response.body ? response.json() : null; };
  const code = (response: Res, status: number, errorCode: string) => { assert.equal(response.statusCode, status, `${response.statusCode}: ${response.body}`); assert.equal(response.json().error.code, errorCode, response.body); };
  async function account(label: string) {
    const email = `${prefix}-${label}@blackpolar.test`;
    ok(await call("POST", "/v1/auth/sign-up/email", undefined, { email, password, name: label }), 200);
    const verification = messages.at(-1)!.replace(/=\r?\n/g, "").match(/verification code is: (\d{6})/i)?.[1];
    ok(await call("POST", "/v1/identity/verification/confirm", undefined, { email, code: verification }), 200);
    const login = await call("POST", "/v1/auth/sign-in/email", undefined, { email, password });
    ok(login, 200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    return { id: user.id, cookie: login.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`).join("; ") };
  }
  /** A synthetic person without a login: enough to be a member and to call the services in-process. */
  async function synthetic(organizationId: string, label: string, role: "MEMBER" | "VIEWER" = "MEMBER") {
    const user = await prisma.user.create({ data: { email: `${prefix}-${label}-${randomUUID().slice(0, 6)}@blackpolar.test`, emailVerified: true, name: label } });
    const membership = await prisma.membership.create({ data: { organizationId, userId: user.id, role } });
    return { id: user.id, membershipId: membership.id };
  }
  const grantPermissions = (organizationId: string, membershipId: string, list: string[]) =>
    prisma.membershipPermissionGrant.createMany({ data: list.map((permission) => ({ organizationId, membershipId, permission })) });
  const hashOf = (title: string, body: string) => createHash("sha256").update(JSON.stringify(["consent-text/v1", title, body]), "utf8").digest("hex");
  const TEXT = "[PROVISIONAL - NOT APPROVED] Synthetic consent text for tests only.";

  // ---- actors (all synthetic) -------------------------------------------------------------------------------------------------------
  const owner = await account("owner");
  const coordinator = await account("coordinator");
  const participant = await account("participant");
  const participantB = await account("participantb");
  const researcher = await account("researcher");
  const outsider = await account("outsider");
  const org = ok(await call("POST", "/v1/organizations", owner.cookie, { name: `Consent ${prefix}` }), 201).id as string;
  const foreignOrg = ok(await call("POST", "/v1/organizations", outsider.cookie, { name: `Foreign ${prefix}` }), 201).id as string;
  const member = async (who: { id: string }, organizationId = org) => prisma.membership.create({ data: { organizationId, userId: who.id, role: "MEMBER" } });
  const coordinatorMembership = await member(coordinator);
  await grantPermissions(org, coordinatorMembership.id, ["consents.documents.read", "consents.documents.manage", "consents.documents.publish", "consents.status.read", "consents.summary.read"]);
  await member(participant);
  await member(participantB);
  const researcherMembership = await member(researcher);
  await grantPermissions(org, researcherMembership.id, ["consents.summary.read"]);
  const base = `/v1/organizations/${org}/consents`;
  const consentsMine = async (userId: string) => (await consents.mine(userId, org)) as unknown[];

  const auditRows = (action: string, actorId?: string) => prisma.auditLog.findMany({ where: { organizationId: org, action, ...(actorId ? { actorId } : {}) }, orderBy: { createdAt: "asc" } });

  // =========================================================================================================== permissions and isolation
  await t.test("permissions: MEMBER/VIEWER hold none of consents.*; each management operation needs its own permission; other organizations see nothing", async () => {
    const mine = ok(await call("GET", `/v1/organizations/${org}/permissions`, participant.cookie), 200);
    assert.deepEqual(mine.permissions.filter((p: string) => p.startsWith("consents.")), []);
    const owners = ok(await call("GET", `/v1/organizations/${org}/permissions`, owner.cookie), 200);
    assert.equal(owners.permissions.filter((p: string) => p.startsWith("consents.")).length, 5);
    code(await call("GET", `${base}/documents`, participant.cookie), 403, "FORBIDDEN");
    code(await call("POST", `${base}/documents`, participant.cookie, { purpose: "x-purpose", title: "t" }), 403, "FORBIDDEN");
    code(await call("GET", `${base}/status?documentId=nope`, participant.cookie), 403, "FORBIDDEN");
    code(await call("GET", `${base}/summary`, participant.cookie), 403, "FORBIDDEN");
    ok(await call("GET", `${base}/summary`, researcher.cookie), 200);
    code(await call("GET", `${base}/status?documentId=nope`, researcher.cookie), 403, "FORBIDDEN");
    code(await call("GET", `${base}/documents`, researcher.cookie), 403, "FORBIDDEN");
    assert.equal((await call("GET", `${base}/me`, outsider.cookie)).statusCode, 404, "a member of another organization is not a member here");
    assert.equal((await call("GET", `${base}/documents`, outsider.cookie)).statusCode, 404);
    assert.equal((await call("GET", `${base}/me`)).statusCode, 401);
  });

  // =========================================================================================================== authoring and publication
  let documentId = "";
  const versionIds: string[] = [];
  let revision = 1;
  const draft = async (title: string, body: string) => {
    const updated = ok(await call("PATCH", `${base}/documents/${documentId}`, coordinator.cookie, { title, body, expectedRevision: revision }), 200);
    revision = updated.draftRevision;
    return updated;
  };
  const publish = async (materialChange: boolean, justification = "test") => {
    const response = await call("POST", `${base}/documents/${documentId}/publish`, coordinator.cookie, { expectedRevision: revision, materialChange, justification });
    const version = ok(response, 201);
    versionIds.push(version.id);
    return version;
  };
  const me = async (cookie: string) => (ok(await call("GET", `${base}/me`, cookie), 200) as Array<Record<string, unknown>>).find((d) => d.documentId === documentId);

  await t.test("authoring: draft with optimistic concurrency, purpose unique, first version always material, hash is the canonical SHA-256, no-op republish refused", async () => {
    const created = ok(await call("POST", `${base}/documents`, coordinator.cookie, { purpose: "research-participation", title: "Participation", body: TEXT }), 201);
    documentId = created.id;
    revision = created.draftRevision;
    assert.equal(created.currentVersion, null);
    code(await call("POST", `${base}/documents`, coordinator.cookie, { purpose: "research-participation", title: "again" }), 409, "CONSENT_PURPOSE_TAKEN");
    assert.equal((await call("POST", `${base}/documents`, coordinator.cookie, { purpose: "Bad Purpose", title: "t" })).statusCode, 400);
    assert.deepEqual(await consentsMine(participant.id), [], "an unpublished document is invisible to members");
    const stale = await call("PATCH", `${base}/documents/${documentId}`, coordinator.cookie, { title: "x", expectedRevision: revision + 5 });
    code(stale, 409, "DRAFT_REVISION_CONFLICT");
    assert.equal(stale.json().error.currentRevision, revision);
    // CRLF and a decomposed accent are stored canonically, so what is previewed is what is hashed.
    const updated = await draft("Participation", `${TEXT}\r\nLine with é.`);
    assert.equal(updated.draftBody, `${TEXT}\nLine with é.`);
    const v1 = await publish(false, "initial version");
    assert.equal(v1.version, 1);
    assert.equal(v1.materialChange, true, "the first version is material even if the publisher said otherwise");
    assert.equal(v1.contentHash, hashOf("Participation", `${TEXT}\nLine with é.`));
    code(await call("POST", `${base}/documents/${documentId}/publish`, coordinator.cookie, { expectedRevision: revision, materialChange: true, justification: "again" }), 422, "CONSENT_NO_CHANGES");
    assert.equal((await call("POST", `${base}/documents/${documentId}/publish`, coordinator.cookie, { expectedRevision: revision, materialChange: true })).statusCode, 400, "a justification is required");
  });
  // =========================================================================================================== accepting
  const accept = (cookie: string, versionId: string, hash: string, id = documentId) => call("POST", `${base}/documents/${id}/accept`, cookie, { versionId, contentHash: hash });
  const current = async () => { const doc = ok(await call("GET", `${base}/documents/${documentId}`, coordinator.cookie), 200); return doc.currentVersion as { id: string; version: number; contentHash: string }; };

  await t.test("accepting: own identity only, exact version and hash, idempotent, audited once; an administrator cannot accept for someone else", async () => {
    const view = await me(participant.cookie);
    assert.equal(view?.status, "NONE");
    assert.equal(view?.grantId, null);
    const v1 = await current();
    const text = ok(await call("GET", `${base}/documents/${documentId}/versions/${v1.id}`, participant.cookie), 200);
    assert.equal(text.contentHash, v1.contentHash);
    assert.ok(!("publishedBy" in text) && !("materialReason" in text), "members see the text, not who published it");
    code(await accept(participant.cookie, v1.id, hashOf("Other", "text")), 409, "CONSENT_CONTENT_MISMATCH");
    code(await accept(participant.cookie, "nonexistent-version", v1.contentHash), 409, "CONSENT_VERSION_NOT_CURRENT");
    assert.equal((await call("POST", `${base}/documents/${documentId}/accept`, owner.cookie, { versionId: v1.id, contentHash: v1.contentHash, userId: participant.id })).statusCode, 400, "no route accepts a subject");
    const first = ok(await accept(participant.cookie, v1.id, v1.contentHash), 200);
    assert.equal(first.created, true);
    assert.equal(first.grant.version, 1);
    const again = ok(await accept(participant.cookie, v1.id, v1.contentHash), 200);
    assert.equal(again.created, false);
    assert.equal(again.grant.id, first.grant.id, "a retry returns the same grant");
    assert.equal((await auditRows("consent.grant", participant.id)).length, 1, "no duplicate audit event");
    // The OWNER accepting affects only the OWNER.
    ok(await accept(owner.cookie, v1.id, v1.contentHash), 200);
    assert.equal((await consents.mine(participantB.id, org)).find((d) => d.documentId === documentId)?.status, "NONE");
    assert.equal(await prisma.consentGrant.count({ where: { documentId, userId: owner.id } }), 1);
    assert.equal(await prisma.consentGrant.count({ where: { documentId } }), 2);
    // A viewer of someone else's text: version 1 was never accepted by B but is the current one, so it is visible; nothing else is.
    ok(await call("GET", `${base}/documents/${documentId}/versions/${v1.id}`, participantB.cookie), 200);
  });

  // =========================================================================================================== versions and derived state
  await t.test("effective state: non-material keeps ACTIVE, material makes OUTDATED, a later non-material never revalidates, accepting the current version restores ACTIVE", async () => {
    await draft("Participation", `${TEXT}\nLine with é. Typo fixed.`);
    const v2 = await publish(false, "typo");
    assert.equal(v2.version, 2);
    assert.equal((await me(participant.cookie))?.status, "ACTIVE", "non-material: the v1 acceptance still stands");
    assert.equal(((await me(participant.cookie))?.currentVersion as { version: number }).version, 2);
    await draft("Participation", `${TEXT}\nNow the data are kept for 5 years.`);
    const v3 = await publish(true, "retention changed");
    assert.equal(v3.version, 3);
    assert.equal((await me(participant.cookie))?.status, "OUTDATED");
    await draft("Participation", `${TEXT}\nNow the data are kept for 5 years. (Formatting.)`);
    await publish(false, "formatting");
    assert.equal((await me(participant.cookie))?.status, "OUTDATED", "a non-material v4 does not validate an acceptance invalidated by material v3");
    const v4 = await current();
    assert.equal(v4.version, 4);
    ok(await accept(participant.cookie, v4.id, v4.contentHash), 200);
    assert.equal((await me(participant.cookie))?.status, "ACTIVE");
    assert.deepEqual((await prisma.consentGrant.findMany({ where: { documentId, userId: participant.id }, orderBy: { seq: "asc" } })).map((g) => g.seq), [1, 2]);
    const list = ok(await call("GET", `${base}/documents/${documentId}/versions`, coordinator.cookie), 200);
    assert.deepEqual(list.map((v: { version: number }) => v.version), [4, 3, 2, 1]);
    assert.equal(list.find((v: { version: number }) => v.version === 3).materialReason, "retention changed", "classification, reason, author and date are recorded");
    // Old versions: visible to who accepted them, hidden from who did not.
    const v1Id = versionIds[0]!;
    ok(await call("GET", `${base}/documents/${documentId}/versions/${v1Id}`, participant.cookie), 200);
    code(await call("GET", `${base}/documents/${documentId}/versions/${v1Id}`, participantB.cookie), 404, "CONSENT_VERSION_NOT_FOUND");
    await assert.rejects(prisma.consentVersion.update({ where: { id: v1Id }, data: { body: "tampered" } }), /append-only/);
  });

  // =========================================================================================================== revocation
  await t.test("revocation: names the grant; idempotent; never reactivates an older grant; a late retry cannot hit a newer acceptance; NONE stays NONE", async () => {
    const view = (await me(participant.cookie))!;
    const grantId = view.grantId as string;
    const revoke = (cookie: string, id: string, doc = documentId) => call("POST", `${base}/documents/${doc}/revoke`, cookie, { grantId: id });
    code(await revoke(participant.cookie, "no-such-grant"), 404, "CONSENT_GRANT_NOT_FOUND");
    code(await revoke(owner.cookie, grantId), 404, "CONSENT_GRANT_NOT_FOUND");
    assert.equal((await me(participant.cookie))?.status, "ACTIVE", "an administrator's attempt changed nothing");
    // An earlier, superseded grant is not revocable (and never becomes the effective one).
    const oldest = await prisma.consentGrant.findFirstOrThrow({ where: { documentId, userId: participant.id, seq: 1 } });
    code(await revoke(participant.cookie, oldest.id), 409, "CONSENT_GRANT_SUPERSEDED");
    const revoked = ok(await revoke(participant.cookie, grantId), 200);
    assert.equal(revoked.status, "REVOKED");
    assert.ok(revoked.revokedAt);
    assert.equal(ok(await revoke(participant.cookie, grantId), 200).status, "REVOKED", "repeating is a no-op");
    assert.equal((await auditRows("consent.revoke", participant.id)).length, 1, "one audit event");
    assert.equal(await prisma.consentRevocation.count({ where: { grantId } }), 1);
    assert.equal((await me(participant.cookie))?.status, "REVOKED", "the earlier unrevoked grants are not reactivated");
    // Re-accept after revoking, then a delayed retry of the old revoke request.
    const v = await current();
    const third = ok(await accept(participant.cookie, v.id, v.contentHash), 200);
    assert.equal(third.created, true);
    assert.equal(third.grant.version, 4);
    const late = ok(await revoke(participant.cookie, grantId), 200);
    assert.equal(late.status, "ACTIVE", "the late retry reports the real state and does not revoke the new acceptance");
    assert.equal(late.grantId, third.grant.id);
    assert.equal((await auditRows("consent.revoke", participant.id)).length, 1);
    // Revoking when nothing was ever accepted is a 404, never REVOKED.
    code(await revoke(participantB.cookie, grantId), 404, "CONSENT_GRANT_NOT_FOUND");
    assert.equal((await me(participantB.cookie))?.status, "NONE");
    const history = ok(await call("GET", `${base}/me/history?limit=2`, participant.cookie), 200);
    assert.equal(history.items.length, 2);
    assert.ok(history.nextCursor);
    assert.deepEqual(history.items.map((i: { version: number }) => i.version), [4, 4], "newest first");
    const rest = ok(await call("GET", `${base}/me/history?limit=50&cursor=${history.nextCursor}`, participant.cookie), 200);
    assert.equal(rest.items.length, 1, "grants 1 and 2 remain; pagination is stable");
  });

  await t.test("revocation survives losing the organization: ex-member, suspended or archived organization; processing still stops", async () => {
    const v = await current();
    const mineNow = (await me(participant.cookie))!;
    const grantId = mineNow.grantId as string;
    await transaction((tx) => consents.require(tx, { organizationId: org, userId: participant.id, purpose: "research-participation" }));
    const denied = async (userId: string, reason: string) => {
      await assert.rejects(transaction((tx) => consents.require(tx, { organizationId: org, userId, purpose: "research-participation" })), (e) => e instanceof DomainError && e.code === "CONSENT_REQUIRED" && e.details?.reason === reason);
    };
    await prisma.organization.update({ where: { id: org }, data: { status: "SUSPENDED" } });
    code(await accept(participantB.cookie, v.id, v.contentHash), 403, "ORGANIZATION_SUSPENDED");
    await prisma.organization.update({ where: { id: org }, data: { status: "ARCHIVED" } });
    code(await accept(participantB.cookie, v.id, v.contentHash), 409, "ORGANIZATION_INACTIVE");
    await prisma.organization.update({ where: { id: org }, data: { status: "SUSPENDED" } });
    // Lose membership and the organization at once; the person can still read and withdraw their own record.
    await prisma.membership.delete({ where: { organizationId_userId: { organizationId: org, userId: participant.id } } });
    assert.equal((await call("GET", `${base}/me`, participant.cookie)).statusCode, 404, "no access to the organization's offering");
    assert.equal((await call("GET", `/v1/organizations/${org}/members`, participant.cookie)).statusCode, 404, "and no other organization resource");
    assert.equal(ok(await call("GET", `${base}/me/history`, participant.cookie), 200).items.length, 3);
    assert.equal((await call("GET", `${base}/me/history`, outsider.cookie)).statusCode, 404, "no records and no membership: nothing to reveal, not even that the organization exists");
    assert.equal(ok(await call("GET", `${base}/me/history`, coordinator.cookie), 200).items.length, 0, "a member with no records gets an empty list");
    await denied(participant.id, "NOT_A_MEMBER");
    const result = ok(await call("POST", `${base}/documents/${documentId}/revoke`, participant.cookie, { grantId }), 200);
    assert.equal(result.status, "REVOKED");
    await prisma.organization.update({ where: { id: org }, data: { status: "ACTIVE" } });
    await member(participant);
    await denied(participant.id, "REVOKED");
    await denied(participantB.id, "NONE");
    // Foreign grant ids never work across organizations or people.
    code(await call("POST", `/v1/organizations/${foreignOrg}/consents/documents/${documentId}/revoke`, outsider.cookie, { grantId }), 404, "CONSENT_GRANT_NOT_FOUND");
  });

  // =========================================================================================================== archive
  await t.test("archive: stops offering and processing, keeps grants and history, still revocable", async () => {
    const doc2 = ok(await call("POST", `${base}/documents`, coordinator.cookie, { purpose: "analytics-use", title: "Analytics", body: TEXT }), 201);
    const v = ok(await call("POST", `${base}/documents/${doc2.id}/publish`, coordinator.cookie, { expectedRevision: doc2.draftRevision, materialChange: true, justification: "initial" }), 201);
    const granted = ok(await accept(participant.cookie, v.id, v.contentHash, doc2.id), 200);
    await transaction((tx) => consents.require(tx, { organizationId: org, userId: participant.id, purpose: "analytics-use" }));
    const archived = ok(await call("POST", `${base}/documents/${doc2.id}/archive`, coordinator.cookie), 200);
    assert.equal(archived.status, "ARCHIVED");
    ok(await call("POST", `${base}/documents/${doc2.id}/archive`, coordinator.cookie), 200);
    assert.equal((await auditRows("consent.document.archive")).length, 1, "archiving twice audits once");
    code(await accept(participantB.cookie, v.id, v.contentHash, doc2.id), 409, "CONSENT_DOCUMENT_ARCHIVED");
    code(await call("PATCH", `${base}/documents/${doc2.id}`, coordinator.cookie, { title: "x", expectedRevision: archived.draftRevision }), 409, "CONSENT_DOCUMENT_ARCHIVED");
    code(await call("POST", `${base}/documents/${doc2.id}/publish`, coordinator.cookie, { expectedRevision: archived.draftRevision, materialChange: true, justification: "x" }), 409, "CONSENT_DOCUMENT_ARCHIVED");
    await assert.rejects(transaction((tx) => consents.require(tx, { organizationId: org, userId: participant.id, purpose: "analytics-use" })), (e) => e instanceof DomainError && e.details?.reason === "DOCUMENT_ARCHIVED");
    const shown = ok(await call("GET", `${base}/me`, participant.cookie), 200).find((d: { documentId: string }) => d.documentId === doc2.id);
    assert.equal(shown.documentStatus, "ARCHIVED", "still listed because the person holds an unrevoked consent");
    assert.equal(ok(await call("POST", `${base}/documents/${doc2.id}/revoke`, participant.cookie, { grantId: granted.grant.id }), 200).status, "REVOKED");
    assert.equal(ok(await call("GET", `${base}/me`, participant.cookie), 200).some((d: { documentId: string }) => d.documentId === doc2.id), false, "gone from the list once revoked");
    assert.equal(await prisma.consentGrant.count({ where: { documentId: doc2.id } }), 1, "history kept");
  });

  // =========================================================================================================== status and summary
  await t.test("status and summary: own permissions, paginated, audited without person data, aggregates suppress small cells and cannot be tuned", async () => {
    const people = [] as Array<{ id: string }>;
    for (let i = 0; i < 9; i++) people.push(await synthetic(org, `member${i}`));
    const v = await current();
    for (const person of people.slice(0, 6)) await consents.accept(person.id, org, documentId, { versionId: v.id, contentHash: v.contentHash });
    const first = ok(await call("GET", `${base}/status?documentId=${documentId}&limit=5`, coordinator.cookie), 200);
    assert.equal(first.items.length, 5);
    assert.ok(first.nextCursor);
    for (const item of first.items) assert.deepEqual(Object.keys(item).sort(), ["acceptedVersion", "grantedAt", "revokedAt", "status", "userId"], "only the strictly necessary fields");
    const seen = new Set<string>(first.items.map((i: { userId: string }) => i.userId));
    let cursor = first.nextCursor as string | null;
    while (cursor) { const page = ok(await call("GET", `${base}/status?documentId=${documentId}&limit=5&cursor=${cursor}`, coordinator.cookie), 200); for (const i of page.items) seen.add(i.userId); cursor = page.nextCursor; }
    assert.equal(seen.size, await prisma.membership.count({ where: { organizationId: org } }), "every current member appears exactly once");
    code(await call("GET", `${base}/status`, coordinator.cookie), 400, "VALIDATION_ERROR");
  });

  await t.test("summary: aggregate only, minimum group size enforced by the server, zero is not suppressed, ex-members excluded, not tunable", async () => {
    const summary = ok(await call("GET", `${base}/summary`, researcher.cookie), 200) as Array<{ documentId: string; counts: Record<string, number | null>; minimumGroupSize: number } & Record<string, unknown>>;
    const row = summary.find((d) => d.documentId === documentId)!;
    assert.equal(row.minimumGroupSize, 5);
    assert.ok(!JSON.stringify(row).includes("userId"), "no individual identifiers");
    // Independent truth from the database, using the same rules written out by hand.
    const members = (await prisma.membership.findMany({ where: { organizationId: org } })).map((m) => m.userId);
    const maxMaterial = (await prisma.consentVersion.aggregate({ where: { documentId, materialChange: true }, _max: { version: true } }))._max.version ?? 0;
    const truth: Record<string, number> = { NONE: 0, ACTIVE: 0, OUTDATED: 0, REVOKED: 0 };
    for (const id of members) {
      const grants = await prisma.consentGrant.findMany({ where: { documentId, userId: id }, orderBy: { seq: "desc" }, take: 1 });
      const latest = grants[0];
      if (!latest) { truth.NONE!++; continue; }
      const version = await prisma.consentVersion.findUniqueOrThrow({ where: { id: latest.versionId } });
      const revoked = await prisma.consentRevocation.findUnique({ where: { grantId: latest.id } });
      truth[revoked ? "REVOKED" : version.version >= maxMaterial ? "ACTIVE" : "OUTDATED"]!++;
    }
    const total = Object.values(truth).reduce((a, b) => a + b, 0);
    assert.ok(total >= 5, "this cohort is large enough to publish");
    for (const [status, value] of Object.entries(row.counts)) {
      if (value === null) continue;
      assert.equal(value, truth[status], status);
      assert.ok(value === 0 || value >= 5, `${status} = ${value} is below the minimum`);
    }
    const hidden = Object.entries(truth).filter(([, v]) => v > 0 && v < 5).map(([k]) => k);
    for (const status of hidden) assert.equal(row.counts[status], null, `${status} (1..4) must be suppressed`);
    if (hidden.length === 1) assert.equal(Object.values(row.counts).filter((v) => v === null).length >= 2, true, "complementary suppression");
    // A small organization publishes nothing at all.
    const tiny = ok(await call("POST", "/v1/organizations", outsider.cookie, { name: `Tiny ${prefix}` }), 201).id as string;
    const tinyDoc = await consents.create(outsider.id, tiny, { purpose: "tiny-study", title: "Tiny", body: TEXT });
    await consents.publish(outsider.id, tiny, tinyDoc.id, { expectedRevision: tinyDoc.draftRevision, materialChange: true, justification: "initial" });
    const tinySummary = (await consents.summary(outsider.id, tiny))[0]!;
    assert.deepEqual(Object.values(tinySummary.counts), [null, null, null, null]);
    // The threshold is not a parameter.
    assert.equal((await call("GET", `${base}/summary?minimumGroupSize=1`, researcher.cookie)).statusCode, 400);
    // Reads are audited with identifiers only.
    const views = await auditRows("consent.status.view");
    assert.ok(views.length >= 1);
    for (const event of views) assert.deepEqual(Object.keys(event.metadata as object).sort(), ["documentId", "purpose", "rows"]);
    assert.ok((await auditRows("consent.summary.view")).length >= 1);
  });

  await t.test("API keys and AI cannot give or withdraw consent", async () => {
    const key = ok(await call("POST", "/v1/security/keys", participant.cookie, { name: "Read access", scopes: ["organizations:read"] }), 201);
    const auth = { authorization: `Bearer ${key.token}` };
    const v = await current();
    code(await call("POST", `${base}/documents/${documentId}/accept`, undefined, { versionId: v.id, contentHash: v.contentHash }, auth), 403, "FORBIDDEN");
    code(await call("POST", `${base}/documents/${documentId}/revoke`, undefined, { grantId: "x" }, auth), 403, "FORBIDDEN");
    code(await call("GET", `${base}/me`, undefined, undefined, auth), 403, "FORBIDDEN");
    assert.equal(await prisma.consentGrant.count({ where: { documentId, userId: participant.id } }), 3, "unchanged");
  });

  // =========================================================================================================== concurrency
  const fresh = async (purpose: string) => {
    const created = await consents.create(coordinator.id, org, { purpose, title: purpose, body: TEXT });
    const version = await consents.publish(coordinator.id, org, created.id, { expectedRevision: created.draftRevision, materialChange: true, justification: "initial" });
    return { id: created.id, version, revision: created.draftRevision };
  };
  const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value }), (error: unknown) => ({ error: error instanceof DomainError ? error.code : `UNEXPECTED:${String(error)}` }));

  await t.test("concurrency: simultaneous accepts, revokes, accept+revoke, publish+accept, publishes and archive+accept keep one effective state and one audit event per change", async () => {
    // Two simultaneous accepts (and twelve): one grant, one audit event.
    const person = await synthetic(org, "racer");
    const doc = await fresh("race-accept");
    const outcomes = await Promise.all(Array.from({ length: 12 }, () => settle(consents.accept(person.id, org, doc.id, { versionId: doc.version.id, contentHash: doc.version.contentHash }))));
    assert.deepEqual(outcomes.filter((o) => "error" in o), []);
    assert.equal(outcomes.filter((o) => "value" in o && o.value.created).length, 1);
    assert.equal(await prisma.consentGrant.count({ where: { documentId: doc.id, userId: person.id } }), 1);
    assert.equal((await prisma.auditLog.findMany({ where: { action: "consent.grant", targetId: doc.id } })).length, 1);
    const grantId = (await prisma.consentGrant.findFirstOrThrow({ where: { documentId: doc.id, userId: person.id } })).id;
    // Two (twelve) simultaneous revokes: one revocation, one audit event, every caller sees REVOKED.
    const revokes = await Promise.all(Array.from({ length: 12 }, () => settle(consents.revoke(person.id, org, doc.id, grantId))));
    assert.deepEqual(revokes.filter((o) => "error" in o), []);
    assert.ok(revokes.every((o) => "value" in o && o.value.status === "REVOKED"));
    assert.equal(await prisma.consentRevocation.count({ where: { grantId } }), 1);
    assert.equal((await prisma.auditLog.findMany({ where: { action: "consent.revoke", targetId: doc.id } })).length, 1);
    // Re-acceptance after revoking creates seq 2 and is the only effective grant.
    const again = await consents.accept(person.id, org, doc.id, { versionId: doc.version.id, contentHash: doc.version.contentHash });
    assert.equal(again.created, true);
    assert.deepEqual((await prisma.consentGrant.findMany({ where: { documentId: doc.id, userId: person.id }, orderBy: { seq: "asc" } })).map((g) => g.seq), [1, 2]);

    // Accept (new version) racing the revoke of the previous grant: either order ends ACTIVE on the newer grant, never a wrong REVOKED.
    for (let trial = 0; trial < 8; trial++) {
      const p = await synthetic(org, `ar${trial}`);
      const d = await fresh(`race-ar-${trial}`);
      const g1 = (await consents.accept(p.id, org, d.id, { versionId: d.version.id, contentHash: d.version.contentHash })).grant;
      const edited = await consents.updateDraft(coordinator.id, org, d.id, { body: `${TEXT} v2 ${trial}`, expectedRevision: d.revision });
      const v2 = await consents.publish(coordinator.id, org, d.id, { expectedRevision: edited.draftRevision, materialChange: true, justification: "material" });
      const [accepted, revoked] = await Promise.all([settle(consents.accept(p.id, org, d.id, { versionId: v2.id, contentHash: v2.contentHash })), settle(consents.revoke(p.id, org, d.id, g1.id))]);
      assert.ok("value" in accepted, JSON.stringify(accepted));
      assert.ok("value" in revoked || revoked.error === "CONSENT_GRANT_SUPERSEDED", JSON.stringify(revoked));
      const mine = (await consents.mine(p.id, org)).find((x) => x.documentId === d.id)!;
      assert.equal(mine.status, "ACTIVE");
      assert.equal(mine.acceptedVersion, 2);
    }

    // Publishing while a person accepts: never an unexpected error, versions stay contiguous, state is derivable.
    const pub = await fresh("race-publish");
    let revision = pub.revision;
    for (let trial = 0; trial < 8; trial++) {
      const p = await synthetic(org, `pa${trial}`);
      const current = (await consents.documents(coordinator.id, org)).find((x) => x.id === pub.id)!.currentVersion!;
      const edited = await consents.updateDraft(coordinator.id, org, pub.id, { body: `${TEXT} change ${trial}`, expectedRevision: revision });
      revision = edited.draftRevision;
      const [a, b] = await Promise.all([settle(consents.accept(p.id, org, pub.id, { versionId: current.id, contentHash: current.contentHash })), settle(consents.publish(coordinator.id, org, pub.id, { expectedRevision: revision, materialChange: true, justification: "material" }))]);
      assert.ok("value" in b, JSON.stringify(b));
      assert.ok("value" in a || a.error === "CONSENT_VERSION_NOT_CURRENT", JSON.stringify(a));
      const status = (await consents.mine(p.id, org)).find((x) => x.documentId === pub.id)!.status;
      assert.equal(status, "value" in a ? "OUTDATED" : "NONE", "an acceptance of the superseded text can never be ACTIVE");
    }
    assert.deepEqual((await prisma.consentVersion.findMany({ where: { documentId: pub.id }, orderBy: { version: "asc" } })).map((v) => v.version), Array.from({ length: 9 }, (_, i) => i + 1));

    // Simultaneous publishes of the same draft: exactly one succeeds.
    const twin = await fresh("race-publish-twin");
    const edited = await consents.updateDraft(coordinator.id, org, twin.id, { body: `${TEXT} twin`, expectedRevision: twin.revision });
    const publishes = await Promise.all(Array.from({ length: 6 }, () => settle(consents.publish(coordinator.id, org, twin.id, { expectedRevision: edited.draftRevision, materialChange: false, justification: "twin" }))));
    assert.equal(publishes.filter((o) => "value" in o).length, 1);
    assert.ok(publishes.filter((o) => "error" in o).every((o) => "error" in o && ["CONSENT_NO_CHANGES", "DRAFT_REVISION_CONFLICT"].includes(o.error)), JSON.stringify(publishes));
    assert.equal(await prisma.consentVersion.count({ where: { documentId: twin.id } }), 2);

    // Archiving during an acceptance: the accept either completes before the archive or is refused; nothing in between.
    for (let trial = 0; trial < 8; trial++) {
      const p = await synthetic(org, `ac${trial}`);
      const d = await fresh(`race-archive-${trial}`);
      const [a, archived] = await Promise.all([settle(consents.accept(p.id, org, d.id, { versionId: d.version.id, contentHash: d.version.contentHash })), settle(consents.archive(coordinator.id, org, d.id))]);
      assert.ok("value" in archived);
      assert.ok("value" in a || a.error === "CONSENT_DOCUMENT_ARCHIVED", JSON.stringify(a));
      assert.equal(await prisma.consentGrant.count({ where: { documentId: d.id } }), "value" in a ? 1 : 0);
    }
  });

  await t.test("database guarantees: append-only records, one revocation per grant, unique sequence, frozen purpose, tenant-matching keys, input checks", async () => {
    const person = await synthetic(org, "dbcheck");
    const doc = await fresh("db-guarantees");
    const grant = (await consents.accept(person.id, org, doc.id, { versionId: doc.version.id, contentHash: doc.version.contentHash })).grant;
    await assert.rejects(prisma.consentGrant.create({ data: { organizationId: org, documentId: doc.id, versionId: doc.version.id, userId: person.id, seq: 1 } }), (e: { code?: string }) => e.code === "P2002", "seq is unique per person and document");
    await consents.revoke(person.id, org, doc.id, grant.id);
    await assert.rejects(prisma.consentRevocation.create({ data: { organizationId: org, grantId: grant.id } }), (e: { code?: string }) => e.code === "P2002", "one revocation per grant");
    await assert.rejects(prisma.consentGrant.update({ where: { id: grant.id }, data: { seq: 9 } }), /append-only/);
    await assert.rejects(prisma.consentGrant.delete({ where: { id: grant.id } }), /append-only/);
    await assert.rejects(prisma.consentRevocation.deleteMany({ where: { grantId: grant.id } }), /append-only/);
    await assert.rejects(prisma.consentVersion.deleteMany({ where: { documentId: doc.id } }), /append-only/);
    await assert.rejects(prisma.consentDocument.update({ where: { id: doc.id }, data: { purpose: "renamed" } }), /frozen/);
    await assert.rejects(prisma.consentDocument.delete({ where: { id: doc.id } }), /cannot be deleted/);
    // A grant cannot mix organizations: the document and version belong to `org`.
    await assert.rejects(prisma.consentGrant.create({ data: { organizationId: foreignOrg, documentId: doc.id, versionId: doc.version.id, userId: person.id, seq: 7 } }), /foreign key|Foreign key/i);
    // Constraint checks (first version material, hash shape, limits).
    const bad = (data: Record<string, unknown>) => prisma.consentVersion.create({ data: { organizationId: org, documentId: doc.id, title: "t", body: "b", contentHash: "a".repeat(64), materialChange: true, materialReason: "r", publishedBy: coordinator.id, version: 50, ...data } as never });
    await assert.rejects(bad({ version: 1, materialChange: false }), /first_is_material|unique|Unique/i);
    await assert.rejects(bad({ contentHash: "XYZ" }), /hash_format/);
    await assert.rejects(bad({ body: "x".repeat(20_001) }), /text_limits/);
    await assert.rejects(prisma.consentDocument.create({ data: { organizationId: org, purpose: "Bad Purpose", draftTitle: "t", createdBy: coordinator.id } }), /purpose_format/);
  });

  // Two independent layers protect the consent records against destructive statements, and each is verified on its own:
  //   1. privileges: the DML-only application role has no TRUNCATE (RM-007, scripts/app-role.sql). It is NEVER granted here.
  //   2. triggers: even a role that does hold TRUNCATE (the table owner) is stopped by the immutability triggers.
  // Every probe runs inside a transaction that is always rolled back, so nothing is changed whichever way a probe turns out.
  await t.test("destructive statements: privileges and triggers are verified independently", async () => {
    const { PrismaClient } = await import("@prisma/client");
    // The schema-owner connection: TEST_OWNER_DATABASE_URL in CI (where tests run as corecrow_app), otherwise the test URL itself.
    const ownerUrl = new URL(process.env.TEST_OWNER_DATABASE_URL || process.env.TEST_DATABASE_URL!);
    assert.ok(["127.0.0.1", "localhost"].includes(ownerUrl.hostname) && ownerUrl.pathname.endsWith("_test"), "Owner probes require the dedicated local *_test database");
    const owner = new PrismaClient({ datasourceUrl: ownerUrl.toString(), log: [] });
    t.after(() => owner.$disconnect());
    const stop = new Error("rolled back");
    /** Runs statements as the owner and always rolls back. Returns null when they all succeeded, else the database error text. */
    const attempt = async (statements: string[]) => {
      try {
        await owner.$transaction(async (tx) => { for (const sql of statements) await tx.$executeRawUnsafe(sql); throw stop; });
        return "unreachable";
      } catch (e) { return e === stop || (e as Error).message === stop.message ? null : String((e as Error).message); }
    };
    const tables = ["ConsentDocument", "ConsentVersion", "ConsentGrant", "ConsentRevocation"];
    const probe = `probe_${prefix.replace(/\W/g, "")}`;

    // 1a. The real application connection: when it is the DML-only role, TRUNCATE must be absent and refused with SQLSTATE 42501.
    const [{ current_user: me }] = await prisma.$queryRaw<{ current_user: string }[]>`SELECT current_user`;
    if (me === "corecrow_app") {
      for (const table of tables) {
        const [{ allowed }] = await prisma.$queryRawUnsafe<{ allowed: boolean }[]>(`SELECT has_table_privilege(current_user, '"${table}"', 'TRUNCATE') AS allowed`);
        assert.equal(allowed, false, `${table}: the application role must not hold TRUNCATE`);
        await assert.rejects(prisma.$executeRawUnsafe(`TRUNCATE "${table}"`), /42501|permission denied/i, `${table}: TRUNCATE is refused by privileges`);
      }
    }
    // 1b. The same restriction, independent of which role the suite connects as: a probe role built like scripts/app-role.sql (DML only).
    for (const table of tables) {
      const refused = await attempt([
        `CREATE ROLE ${probe} NOLOGIN`, `GRANT USAGE ON SCHEMA public TO ${probe}`,
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${probe}`,
        `SET LOCAL ROLE ${probe}`, `TRUNCATE "${table}"`,
      ]);
      assert.match(refused ?? "TRUNCATE SUCCEEDED", /42501|permission denied/i, `${table}: a DML-only role cannot TRUNCATE`);
    }
    // 2. Integrity: a plain TRUNCATE of a referenced table is refused by the foreign keys; the leaf table reaches its trigger.
    for (const table of tables) {
      const refused = await attempt([`TRUNCATE "${table}"`]);
      assert.match(refused ?? "TRUNCATE SUCCEEDED", /append-only|cannot be deleted|referenced in a foreign key/, `${table}: plain TRUNCATE is refused for the owner`);
    }
    // 3. Triggers: CASCADE gets past the foreign keys, so only the immutability triggers can refuse it (the owner holds TRUNCATE).
    for (const table of tables) {
      const refused = await attempt([`TRUNCATE "${table}" CASCADE`]);
      assert.match(refused ?? "TRUNCATE SUCCEEDED", /append-only|cannot be deleted/, `${table}: the trigger refuses TRUNCATE CASCADE even for the owner`);
      assert.doesNotMatch(refused ?? "", /42501|permission denied/i, `${table}: refused by a trigger, not by missing privileges`);
    }
    // 4. Nothing was lost.
    assert.ok((await prisma.consentVersion.count()) > 0 && (await prisma.consentGrant.count()) > 0);
  });

  await t.test("audit carries identifiers only: no text, no credentials, nothing beyond the allowed keys", async () => {
    const rows = await prisma.auditLog.findMany({ where: { organizationId: org, action: { startsWith: "consent." } } });
    assert.ok(rows.length > 20);
    const allowed = new Set(["documentId", "purpose", "versionId", "version", "materialChange", "draftRevision", "rows", "documents"]);
    for (const row of rows) {
      for (const key of Object.keys((row.metadata ?? {}) as object)) assert.ok(allowed.has(key), `${row.action}: ${key}`);
      assert.ok(!JSON.stringify(row).includes("PROVISIONAL"), "never the consent text");
      assert.ok(!/cookie|token|password|secret/i.test(JSON.stringify(row.metadata ?? {})));
    }
  });

  await t.test("contract: the generated OpenAPI documents every consents route", async () => {
    const spec = ok(await call("GET", "/v1/openapi.json"), 200);
    for (const path of ["me", "me/history", "documents", "documents/{documentId}", "documents/{documentId}/accept", "documents/{documentId}/revoke", "documents/{documentId}/archive", "documents/{documentId}/publish", "documents/{documentId}/versions", "documents/{documentId}/versions/{versionId}", "status", "summary"])
      assert.ok(spec.paths[`/v1/organizations/{organizationId}/consents/${path}`], path);
  });
});
