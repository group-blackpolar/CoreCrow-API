import assert from "node:assert/strict";
import { test } from "node:test";
import { ImportStageClock } from "../src/modules/north/data/import-metrics.js";

test("import stage clock reports overlap instead of attributing shared CPU to one stage", async () => {
  const alone = new ImportStageClock("SECURITY", "w", 1);
  await alone.part("hashRead", () => new Promise((resolve) => setTimeout(resolve, 5)));
  const one = alone.finish("SUCCEEDED");
  assert.equal(one.overlappingStages, 1);
  assert.ok(one.parts.hashRead! >= 4 && one.parts.hashRead! <= one.wallMs);

  const first = new ImportStageClock("ANALYSIS", "w", 1);
  const second = new ImportStageClock("MATERIALIZATION", "w", 1);
  await first.part("parse", () => Promise.resolve());
  const firstSample = first.finish("AWAITING_MAPPING");
  const secondSample = second.finish("SUCCEEDED");
  assert.equal(firstSample.overlappingStages, 2, "processCpuMs is an upper bound when stages overlap");
  assert.equal(secondSample.overlappingStages, 2);
  assert.equal(new ImportStageClock("SECURITY", "w", 1).finish("IDLE").overlappingStages, 1, "finished stages stop counting");
});
