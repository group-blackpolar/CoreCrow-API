import assert from "node:assert/strict";
import test from "node:test";
import { hit, resetLimiter } from "../src/modules/service-auth/limiter.js";
import { isServiceScope, serviceScopes } from "../src/modules/service-auth/scopes.js";
import { HANDLE_SHAPE, TOKEN_SHAPE } from "../src/modules/service-auth/authenticate.js";
import { sha256 } from "../src/modules/service-auth/token.js";

test("service-auth units: limiter window, scope registry, credential shapes, hashing", () => {
  resetLimiter();
  assert.deepEqual([1, 2, 3, 4].map(() => hit("k", 3, 1000, 0)), [true, true, true, false]);
  assert.equal(hit("k", 3, 1000, 1001), true, "window rolls over");
  assert.equal(hit("other", 3, 1000, 0), true, "keys are independent");
  assert.ok(serviceScopes.every(isServiceScope) && !isServiceScope("admin") && !isServiceScope("consents.documents.publish"));
  assert.ok(TOKEN_SHAPE.test(`Bearer svc_${"a".repeat(64)}`) && !TOKEN_SHAPE.test(`Bearer svc_${"a".repeat(63)}`) && !TOKEN_SHAPE.test(`Bearer bp_${"a".repeat(64)}`));
  assert.ok(HANDLE_SHAPE.test(`p1ds_${"A".repeat(43)}`) && !HANDLE_SHAPE.test(`p1ds_${"A".repeat(42)}`) && !HANDLE_SHAPE.test(`p1ds_${"A".repeat(43)}!`));
  assert.equal(sha256("x"), "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881");
});
