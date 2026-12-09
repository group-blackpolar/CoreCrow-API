import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalText, contentHash, MAX_BODY_LENGTH } from "../src/modules/consents/text.js";
import { effectiveStatus, suppressCounts, MINIMUM_GROUP_SIZE, type LatestGrant } from "../src/modules/consents/state.js";
import { effectivePermissions, permissions } from "../src/modules/authorization/policy.js";
import { aiTools, type RegisteredAITool } from "../src/modules/ai/tool-registry.js";
import { DomainError } from "../src/shared/errors.js";

/** ADR 033, pure parts: canonical text and hash, effective state, small-cell suppression, permission defaults, AI exclusion. */
const consentPermissions = permissions.filter((permission) => permission.startsWith("consents."));
const reject = (fn: () => unknown, code: string) => assert.throws(fn, (error) => error instanceof DomainError && error.code === code);

test("canonical text: line terminators become LF, NFC is applied, and the hash is a fixed SHA-256 vector", () => {
  const sloppy = canonicalText({ title: "  Consentimiento de prueba ", body: "L" + "i" + "\u0301" + "nea 1" + "\r\n" + "L" + "\u00ED" + "nea 2" + "\r" }, true);
  assert.deepEqual(sloppy, { title: "Consentimiento de prueba", body: "L" + "\u00ED" + "nea 1\nL" + "\u00ED" + "nea 2" });
  assert.equal(contentHash(sloppy), "821a253560d55b2094e04159ae759603e5947f9c1c2ab93ee4fa077d69964bf9");
  // The serialization is exactly UTF-8 JSON of ["consent-text/v1", title, body]:
  assert.equal(contentHash(sloppy), createHash("sha256").update(Buffer.from(JSON.stringify(["consent-text/v1", sloppy.title, sloppy.body]), "utf8")).digest("hex"));
  assert.notEqual(contentHash({ title: "a", body: "b" }), contentHash({ title: "b", body: "a" }), "title and body are not interchangeable");
  assert.notEqual(contentHash({ title: "a", body: "b" }), contentHash({ title: "a", body: "b " + "." }));
});

test("canonical text: rejects control, bidi override, lone surrogate, multi-line title, oversize and (when complete) empty text", () => {
  reject(() => canonicalText({ title: "t", body: "x" + "\u0007" + "y" }, true), "CONSENT_TEXT_INVALID");
  reject(() => canonicalText({ title: "t", body: "x" + "\u202E" + "y" }, true), "CONSENT_TEXT_INVALID");
  reject(() => canonicalText({ title: "t", body: "x" + "\uD800" + "y" }, true), "CONSENT_TEXT_INVALID");
  reject(() => canonicalText({ title: "two" + "\n" + "lines", body: "x" }, true), "CONSENT_TEXT_INVALID");
  reject(() => canonicalText({ title: "t", body: "x".repeat(MAX_BODY_LENGTH + 1) }, false), "CONSENT_TEXT_INVALID");
  reject(() => canonicalText({ title: "t", body: "   " }, true), "CONSENT_TEXT_EMPTY");
  assert.doesNotThrow(() => canonicalText({ title: "t", body: "" }, false), "drafts may be saved empty");
  assert.doesNotThrow(() => canonicalText({ title: "t", body: "x".repeat(MAX_BODY_LENGTH) }, true));
  // The limit counts characters, not UTF-16 units: 20 000 emoji are allowed even though they occupy 40 000 units.
  assert.doesNotThrow(() => canonicalText({ title: "t", body: "\u{1F600}".repeat(MAX_BODY_LENGTH) }, true));
  assert.equal(canonicalText({ title: "t", body: "a" + "\t" + "b" }, true).body, "a" + "\t" + "b", "tab is allowed");
});

const grant = (version: number, revoked = false): LatestGrant => ({ grantId: "g", versionId: "v", version, grantedAt: new Date(0), revokedAt: revoked ? new Date(1) : null });
test("effective state: NONE, ACTIVE, OUTDATED, REVOKED; only the latest grant counts; a later non-material version never revalidates", () => {
  assert.equal(effectiveStatus(null, 1), "NONE");
  assert.equal(effectiveStatus(grant(1), 1), "ACTIVE");
  assert.equal(effectiveStatus(grant(1), 3), "OUTDATED", "material v3 outdates v1");
  assert.equal(effectiveStatus(grant(1), 3), "OUTDATED", "a non-material v4 leaves the threshold at 3, so v1 stays outdated");
  assert.equal(effectiveStatus(grant(3), 3), "ACTIVE");
  assert.equal(effectiveStatus(grant(3), 3), "ACTIVE", "a non-material v4 keeps a v3 acceptance valid");
  assert.equal(effectiveStatus(grant(2, true), 1), "REVOKED", "revoked wins; the caller only passes the latest grant, so an older one is never reactivated");
});

test("small-cell suppression: whole cohort below the minimum, 1..4 cells, complementary cell, exact zeros", () => {
  const counts = (ACTIVE: number, OUTDATED: number, REVOKED: number, NONE: number) => ({ ACTIVE, OUTDATED, REVOKED, NONE });
  assert.equal(MINIMUM_GROUP_SIZE, 5);
  assert.deepEqual(suppressCounts(counts(2, 1, 0, 1)), { ACTIVE: null, OUTDATED: null, REVOKED: null, NONE: null }, "cohort of 4 publishes nothing, zeros included");
  assert.deepEqual(suppressCounts(counts(20, 0, 0, 0)), { ACTIVE: 20, OUTDATED: 0, REVOKED: 0, NONE: 0 }, "a real zero stays 0");
  assert.deepEqual(suppressCounts(counts(10, 7, 3, 5)), { ACTIVE: 10, OUTDATED: 7, REVOKED: null, NONE: null }, "one small cell also hides the smallest other non-zero cell");
  assert.deepEqual(suppressCounts(counts(10, 2, 3, 5)), { ACTIVE: 10, OUTDATED: null, REVOKED: null, NONE: 5 }, "two small cells need no complement");
  assert.deepEqual(suppressCounts(counts(5, 0, 0, 0)), { ACTIVE: 5, OUTDATED: 0, REVOKED: 0, NONE: 0 }, "exactly the minimum is published");
});

test("permissions: five consents.* in the registry; OWNER holds all, ADMIN only documents.read (CR-1), MEMBER, VIEWER and BILLING_ADMIN none", () => {
  assert.deepEqual(consentPermissions, ["consents.documents.read", "consents.documents.manage", "consents.documents.publish", "consents.status.read", "consents.summary.read"]);
  for (const permission of consentPermissions) assert.ok(effectivePermissions("OWNER").includes(permission), `OWNER ${permission}`);
  assert.deepEqual(effectivePermissions("ADMIN").filter((p) => p.startsWith("consents.")), ["consents.documents.read"], "CR-1: ADMIN gets no consent reporting/management by default");
  assert.ok(effectivePermissions("ADMIN", ["consents.status.read"]).includes("consents.status.read"), "…but an explicit grant works");
  for (const role of ["MEMBER", "VIEWER", "BILLING_ADMIN", "UNKNOWN"]) assert.deepEqual(effectivePermissions(role).filter((p) => p.startsWith("consents.")), [], role);
  assert.deepEqual(effectivePermissions("MEMBER", ["consents.status.read"]).filter((p) => p.startsWith("consents.")), ["consents.status.read"], "a group grant adds exactly what it names");
  assert.ok(!consentPermissions.some((p) => /\.(accept|revoke|self)/.test(p)), "own consent is never behind an administrable permission");
});

test("AI tools cannot give or withdraw consent: no registered tool names consents or requires a consents.* permission", () => {
  const registered = (aiTools as unknown as { registered: RegisteredAITool[] }).registered;
  assert.ok(registered.length > 0);
  for (const tool of registered) {
    assert.doesNotMatch(tool.name, /consent/i, tool.name);
    assert.ok(!tool.requiredPermissions.some((p) => p.startsWith("consents.")), tool.name);
  }
});
