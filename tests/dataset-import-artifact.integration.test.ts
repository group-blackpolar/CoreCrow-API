import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { baseParts, generatedSheet, NS, writeXlsx } from "./support/xlsx-fixtures.js";

// T-007 step 2 (ADR-DE2-001 §7): analysis writes a normalized artifact and materialization reads it instead of the
// workbook. Must persist exactly what the workbook path persists, with both writers. Needs an isolated, migrated
// PostgreSQL (TEST_DATABASE_URL=..._test). EQUIVALENCE_XLSX=<path>[;<path>] also runs real workbooks.
test("materializing from the analysis artifact persists exactly what parsing the workbook persisted", { skip: !process.env.TEST_DATABASE_URL, timeout: 3_600_000 }, async (t) => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.pathname.endsWith("_test"), "Tests require a dedicated local *_test database");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const { prisma } = await import("../src/lib/database.js");
  const { FakeObjectStorage } = await import("../src/infrastructure/object-storage.js");
  const { NorthDatasetImportAnalysisWorker } = await import("../src/modules/north/data/import-analysis-worker.js");
  const { StreamingDatasetImportAnalyzer } = await import("../src/modules/north/data/import-analysis-parser.js");
  const { NorthDatasetImportMaterializationWorker } = await import("../src/modules/north/data/import-materialization-worker.js");
  const { StreamingDatasetImportMaterializer } = await import("../src/modules/north/data/import-materialization-parser.js");
  const { importArtifactObjects, resetImportArtifactSweep, sweepImportArtifacts } = await import("../src/modules/north/data/import-artifact.js");
  const scratch = mkdtempSync(join(tmpdir(), "dataset-artifact-"));
  const previousFlag = process.env.NORTH_IMPORT_ARTIFACT;
  t.after(async () => {
    if (previousFlag === undefined) delete process.env.NORTH_IMPORT_ARTIFACT; else process.env.NORTH_IMPORT_ARTIFACT = previousFlag;
    await prisma.$disconnect();
    rmSync(scratch, { recursive: true, force: true });
  });

  /** Counts reads per key, so a test can prove which object a stage read. */
  class CountingStorage extends FakeObjectStorage {
    readonly reads = new Map<string, number>();
    override async openPrivateRead(key: string, versionId?: string) {
      this.reads.set(key, (this.reads.get(key) ?? 0) + 1);
      return super.openPrivateRead(key, versionId);
    }
  }
  const storage = new CountingStorage();
  // Heartbeat longer than any run here: with the legacy writer a renewal that waits on the job row during a long commit
  // (deferred row FK, ~9 s for 850 k rows) then finds the job finished and reports LEASE_LOST although it SUCCEEDED.
  // That race predates this change and is tracked separately.
  const lease = { leaseMilliseconds: 900_000, heartbeatMilliseconds: 600_000, retryDelayMilliseconds: 1_000 };
  const analysisWorker = new NorthDatasetImportAnalysisWorker("artifact-analysis", new StreamingDatasetImportAnalyzer(storage), lease);

  const prefix = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { email: `${prefix}-artifact@blackpolar.test`, emailVerified: true } });
  const organization = await prisma.organization.create({ data: { name: `Artifact ${prefix}`, slug: `artifact-${prefix}` } });
  const membership = await prisma.membership.create({ data: { organizationId: organization.id, userId: user.id, role: "OWNER" } });
  // Older than anything another suite may have left queued, so the workers below claim these jobs first.
  const early = new Date("2000-01-01T00:00:00Z");

  /** Uploaded and security-approved, then analyzed by the real worker (with or without artifact). */
  const analyzedJob = async (datasetId: string, bytes: Buffer, artifact: boolean) => {
    process.env.NORTH_IMPORT_ARTIFACT = String(artifact);
    const storageKey = `imports/${prefix}/${randomUUID()}`;
    const storageVersionId = storage.put(storageKey, { bytes, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", checksum: "" })!;
    const job = await prisma.northDatasetImportJob.create({ data: {
      organizationId: organization.id, datasetId, requestedBy: user.id, requestedMembershipId: membership.id,
      idempotencyOperation: "DATASET_IMPORT_PREPARE", idempotencyKey: randomUUID(), requestHash: createHash("sha256").update(randomUUID()).digest("hex"), filename: "x.xlsx",
      declaredMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", declaredSize: BigInt(bytes.byteLength), declaredChecksum: createHash("sha256").update(bytes).digest("hex"),
      storageKey, storageVersionId, status: "SECURITY_APPROVED", scanStatus: "APPROVED", confirmedAt: early, securityApprovedAt: early, availableAt: early,
    } });
    assert.equal(await analysisWorker.runOnce(), "AWAITING_MAPPING");
    return prisma.northDatasetImportJob.findUniqueOrThrow({ where: { id: job.id } });
  };
  const activate = async (job: { id: string; datasetId: string }, columns: unknown[], duplicates: "KEEP" | "SKIP_EXACT") => {
    const mapping = await prisma.northDatasetImportMappingVersion.create({ data: { organizationId: organization.id, datasetId: job.datasetId, importId: job.id, version: 1, sheetOrdinal: 0, headerRow: 1, definition: { columns, duplicates } as never, createdBy: user.id } });
    await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { status: "READY_TO_ACTIVATE", activationMappingId: mapping.id, activationRequestedBy: user.id, availableAt: early } });
  };
  const materialize = async (job: { id: string; storageKey: string }, artifact: boolean, writer: "legacy" | "copy") => {
    process.env.NORTH_IMPORT_ARTIFACT = String(artifact);
    const workbookReads = storage.reads.get(job.storageKey) ?? 0;
    const started = Date.now();
    assert.equal(await new NorthDatasetImportMaterializationWorker(`artifact-${prefix}`, new StreamingDatasetImportMaterializer(storage), { ...lease, writer }).runOnce(), "SUCCEEDED");
    const seconds = (Date.now() - started) / 1000;
    const batch = await prisma.northDatasetImportBatch.findUniqueOrThrow({ where: { importId: job.id } });
    const [digest] = await prisma.$queryRaw<Array<{ rows: bigint; md5: string }>>`
      SELECT COUNT(*) AS rows, md5(string_agg("ordinal"::text || ':' || "values"::text, E'\\n' ORDER BY "ordinal")) AS md5
      FROM "NorthDatasetRow" WHERE "batchId" = ${batch.id}`;
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "NORTH_DATASET_REVISION_ACTIVATED", metadata: { path: ["importId"], equals: job.id } } });
    return {
      result: { rowCount: batch.rowCount, parserVersion: batch.parserVersion, rows: Number(digest!.rows), md5: digest!.md5, skipped: (audit.metadata as { skippedDuplicates: number }).skippedDuplicates },
      workbookRead: (storage.reads.get(job.storageKey) ?? 0) > workbookReads, seconds,
    };
  };

  /** Reference first (no artifact anywhere), then the artifact with both writers, mapped onto the reference's fields. */
  const compare = async (label: string, file: string, duplicates: "KEEP" | "SKIP_EXACT", allText = false) => {
    const bytes = readFileSync(file);
    const dataset = await prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: label }, slug: `${label}-${duplicates === "KEEP" ? "keep" : "skip"}-${prefix}`, createdBy: user.id } });
    const reference = await analyzedJob(dataset.id, bytes, false);
    assert.equal(reference.artifact, null, "the rollback flag writes no artifact");
    const analysis = await prisma.northDatasetImportAnalysis.findUniqueOrThrow({ where: { importId: reference.id } });
    const sheet = (analysis.workbook as { sheets: Array<{ columns: Array<{ ordinal: number; header: string | null; inferredType: string }> }> }).sheets[0]!;
    await activate(reference, sheet.columns.map((column) => ({ sourceOrdinal: column.ordinal, action: "CREATE", key: `c${column.ordinal}`, displayName: { en: column.header || `C${column.ordinal}` }, canonicalType: allText || column.inferredType === "EMPTY" ? "TEXT" : column.inferredType, nullable: true })), duplicates);
    const legacy = await materialize(reference, false, "legacy");
    assert.equal(legacy.workbookRead, true);
    const fields = new Map((await prisma.northDatasetField.findMany({ where: { datasetId: dataset.id } })).map((field) => [field.key, field.id]));
    const mapped = sheet.columns.map((column) => ({ sourceOrdinal: column.ordinal, action: "MAP", fieldId: fields.get(`c${column.ordinal}`)! }));
    const runs: Record<string, number> = { "workbook-legacy": legacy.seconds };
    for (const [artifact, writer] of [[false, "copy"], [true, "legacy"], [true, "copy"]] as const) {
      const job = await analyzedJob(dataset.id, bytes, artifact);
      const objects = importArtifactObjects(job.artifact);
      assert.equal(objects.length, artifact ? 1 : 0);
      if (artifact) assert.ok(objects[0]!.key.startsWith(`artifacts/${organization.id}/${job.id}/`));
      await activate(job, mapped, duplicates);
      const run = await materialize(job, artifact, writer);
      assert.equal(run.workbookRead, !artifact, "with a valid artifact, materialization must not read the workbook");
      assert.deepEqual(run.result, legacy.result);
      runs[`${artifact ? "artifact" : "workbook"}-${writer}`] = run.seconds;
    }
    console.log(`# ${label} ${duplicates}: ${legacy.result.rows} rows, md5 ${legacy.result.md5}, materialize s ${JSON.stringify(runs)}`);
    return { dataset, mapped, bytes };
  };

  // Edge cases the encoding must carry exactly: tab, newline, CR and backslash in text, empty shared string, inline and
  // formula-less str cells, booleans, dates, big and negative numbers, sparse rows and exact duplicates.
  const edge = await writeXlsx(scratch, "edge.xlsx", baseParts({
    shared: ["", "back\\slash", "tab_x0009_in", "line_x000A_feed_x000D_"],
    rows: `<row r="1"><c r="A1" t="inlineStr"><is><t>Text</t></is></c><c r="B1" t="inlineStr"><is><t>Number</t></is></c><c r="C1" t="inlineStr"><is><t>Date</t></is></c><c r="D1" t="inlineStr"><is><t>Flag</t></is></c><c r="F1" t="inlineStr"><is><t>Gap</t></is></c></row>`
      + `<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>1e21</v></c><c r="C2" s="1"><v>45292.75</v></c><c r="D2" t="b"><v>1</v></c><c r="F2" t="str"><v>a\\tb</v></c></row>`
      + `<row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3"><v>-0.1</v></c><c r="C3" s="2"><v>45000.5</v></c><c r="D3" t="b"><v>0</v></c></row>`
      + `<row r="4"><c r="A4" t="s"><v>3</v></c><c r="B4"><v>-0</v></c><c r="C4" t="d"><v>2024-02-29T10:11:12.345Z</v></c></row>`
      + `<row r="5"><c r="A5" t="s"><v>0</v></c><c r="F5" t="inlineStr"><is><t>only gap</t></is></c></row>`
      + `<row r="7"><c r="A7" t="s"><v>3</v></c><c r="B7"><v>-0</v></c><c r="C7" t="d"><v>2024-02-29T10:11:12.345Z</v></c></row>`
      + `<row r="8"><c r="B8"><v>9007199254740993</v></c><c r="E8" t="inlineStr"><is><t>  spaced  </t></is></c></row>`,
  }));
  for (const duplicates of ["KEEP", "SKIP_EXACT"] as const) await compare("edge", edge, duplicates, true);
  const generated = await writeXlsx(scratch, "generated.xlsx", baseParts({ sheetXml: generatedSheet(20_000) }));
  const { dataset, mapped, bytes } = await compare("generated", generated, "KEEP");
  for (const [index, real] of (process.env.EQUIVALENCE_XLSX ?? "").split(";").filter((path) => path && existsSync(path)).entries())
    for (const duplicates of ["KEEP", "SKIP_EXACT"] as const) await compare(`real${index + 1}`, real, duplicates);

  await t.test("a tampered, stale or foreign artifact is never used: the workbook is parsed instead", async () => {
    const reference = await prisma.northDatasetImportBatch.findFirstOrThrow({ where: { datasetId: dataset.id }, orderBy: { createdAt: "asc" } });
    const [expected] = await prisma.$queryRaw<Array<{ md5: string }>>`SELECT md5(string_agg("ordinal"::text || ':' || "values"::text, E'\\n' ORDER BY "ordinal")) AS md5 FROM "NorthDatasetRow" WHERE "batchId" = ${reference.id}`;
    const cases: Array<[string, (artifact: Record<string, unknown> & { sheets: Array<Record<string, unknown>> }) => void]> = [
      ["same size, other bytes", (artifact) => {
        const sheet = artifact.sheets[0]!;
        const tampered = Buffer.alloc(sheet.bytes as number, 0x1f);
        sheet.versionId = storage.put(sheet.key as string, { bytes: tampered, mime: "application/gzip", checksum: "" })!;
      }],
      ["missing version", (artifact) => { artifact.sheets[0]!.versionId = "fake-version-missing"; }],
      ["parser version changed", (artifact) => { artifact.parserVersion = "ooxml-stream-0"; }],
      ["other organization", (artifact) => { artifact.organizationId = randomUUID(); }],
      ["other object version", (artifact) => { artifact.storageVersionId = "fake-version-other"; }],
    ];
    for (const [label, change] of cases) {
      const job = await analyzedJob(dataset.id, bytes, true);
      const artifact = structuredClone(job.artifact) as Record<string, unknown> & { sheets: Array<Record<string, unknown>> };
      change(artifact);
      await prisma.northDatasetImportJob.update({ where: { id: job.id }, data: { artifact: artifact as never } });
      await activate(job, mapped, "KEEP");
      const run = await materialize(job, true, "legacy");
      assert.equal(run.workbookRead, true, label);
      assert.equal(run.result.md5, expected!.md5, label);
    }
  });

  await t.test("NORTH_IMPORT_ARTIFACT=false ignores an existing artifact", async () => {
    const job = await analyzedJob(dataset.id, bytes, true);
    assert.equal(importArtifactObjects(job.artifact).length, 1);
    await activate(job, mapped, "KEEP");
    assert.equal((await materialize(job, false, "copy")).workbookRead, true);
  });

  await t.test("text that UTF-8 cannot carry gets no artifact", async () => {
    const lone = await writeXlsx(scratch, "lone.xlsx", baseParts({ rows: `<row r="1"><c r="A1" t="inlineStr"><is><t>H</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>bad _xD800_ half</t></is></c></row>` }));
    const lonely = await prisma.northDataset.create({ data: { organizationId: organization.id, name: { en: "lone" }, slug: `lone-${prefix}`, createdBy: user.id } });
    const job = await analyzedJob(lonely.id, readFileSync(lone), true);
    assert.equal(job.artifact, null);
  });

  await t.test("artifacts of jobs that ended over a day ago are deleted, version and reference", async () => {
    const jobs = await prisma.northDatasetImportJob.findMany({ where: { organizationId: organization.id, status: "SUCCEEDED" }, orderBy: { createdAt: "asc" } });
    const withArtifact = jobs.filter((job) => importArtifactObjects(job.artifact).length);
    assert.ok(withArtifact.length >= 2);
    const [old, recent] = withArtifact;
    await prisma.northDatasetImportJob.update({ where: { id: old!.id }, data: { completedAt: new Date(Date.now() - 25 * 60 * 60_000) } });
    resetImportArtifactSweep();
    assert.ok(await sweepImportArtifacts(storage) >= 1);
    const [object] = importArtifactObjects(old!.artifact);
    await assert.rejects(storage.openPrivateRead(object!.key, object!.versionId));
    assert.equal((await prisma.northDatasetImportJob.findUniqueOrThrow({ where: { id: old!.id } })).artifact, null);
    const kept = importArtifactObjects(recent!.artifact)[0]!;
    assert.ok(await storage.openPrivateRead(kept.key, kept.versionId), "a job that ended recently keeps its artifact");
  });
});
