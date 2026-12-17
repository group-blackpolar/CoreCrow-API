import assert from "node:assert/strict";
import test from "node:test";
import { EXPORT_JOB_TTL_MS, MAX_EXPORT_JOBS, readExportJob, startExportJob, type ExportFile } from "../src/modules/north/data/export-jobs.js";
import { DomainError } from "../src/shared/errors.js";

const file: ExportFile = { format: "csv", filename: "a.csv", mime: "text/csv", total: 3, rows: 3, data: Buffer.from("x") };
const never = () => new Promise<ExportFile>(() => undefined);
const later = () => new Promise((resolve) => setTimeout(resolve, 5));
const code = (run: () => unknown) => { try { run(); } catch (error) { return (error as DomainError).code; } return null; };

test("a job runs in the background, reports DONE and is private to its owner", async () => {
  const id = startExportJob("u1", "o1", async () => file);
  await later();
  const job = readExportJob("u1", "o1", id);
  assert.equal(job.status, "DONE");
  assert.equal(job.file, file);
  assert.equal(code(() => readExportJob("u2", "o1", id)), "NOT_FOUND");
  assert.equal(code(() => readExportJob("u1", "o2", id)), "NOT_FOUND");
  assert.equal(code(() => readExportJob("u1", "o1", "missing")), "NOT_FOUND");
});

test("a failure keeps a reader-safe message for domain errors only", async () => {
  const a = startExportJob("u3", "o1", async () => { throw new DomainError(422, "EXPORT_COUNT_OUT_OF_RANGE", "Export count must be between 100 and 50"); });
  const b = startExportJob("u4", "o1", async () => { throw new Error("connection string leaked"); });
  await later();
  assert.deepEqual(readExportJob("u3", "o1", a).error, { code: "EXPORT_COUNT_OUT_OF_RANGE", message: "Export count must be between 100 and 50" });
  assert.equal(readExportJob("u4", "o1", b).error?.message, "The export could not be completed");
});

test("a finished file expires", async () => {
  const id = startExportJob("u6", "o1", async () => file, 0);
  await later();
  assert.equal(readExportJob("u6", "o1", id).status, "DONE");
  assert.equal(code(() => readExportJob("u6", "o1", id, Date.now() + EXPORT_JOB_TTL_MS + 1)), "NOT_FOUND");
});

// Last: it leaves never-ending jobs behind, which keep the global slots taken.
test("one running job per person and a global limit", () => {
  startExportJob("u5", "o1", never);
  assert.equal(code(() => startExportJob("u5", "o1", never)), "EXPORT_IN_PROGRESS");
  for (let i = 0; i < MAX_EXPORT_JOBS; i++) { try { startExportJob(`busy${i}`, "o1", never); } catch { /* the limit may already be reached */ } }
  assert.equal(code(() => startExportJob("late", "o1", never)), "EXPORT_BUSY");
});
