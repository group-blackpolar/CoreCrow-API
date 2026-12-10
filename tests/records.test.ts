import assert from "node:assert/strict";
import test from "node:test";
import { median, susScore } from "../src/modules/records/sus.js";
import { sniffMime } from "../src/modules/records/evidence-store.js";

test("records: SUS scoring, median and file signature", () => {
  assert.equal(susScore([5, 1, 5, 1, 5, 1, 5, 1, 5, 1]), 100);
  assert.equal(susScore([1, 5, 1, 5, 1, 5, 1, 5, 1, 5]), 0);
  assert.equal(susScore([3, 3, 3, 3, 3, 3, 3, 3, 3, 3]), 50);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, 2]), 3);
  assert.equal(median([]), null);
  assert.equal(sniffMime(Buffer.from("%PDF-1.7 synthetic")), "application/pdf");
  assert.equal(sniffMime(Buffer.from("<script>alert(1)</script>")), null);
});
