import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "../../../lib/database.js";
import type { Transaction } from "../../../shared/transaction.js";
import { DomainError } from "../../../shared/errors.js";
import { transaction } from "../../../shared/transaction.js";
import { auditRepository } from "../../audit/repository.js";
import { preferIdleOrganizations } from "./import-claim-fairness.js";
import type { DatasetImportMappingColumn } from "./import-analysis-types.js";
import type { DatasetImportMaterializer, MaterializationColumn, MaterializationStats } from "./import-materialization-parser.js";
import { DatasetCopyWriter, LeaseLostError, sweepUnpublishedBatch } from "./import-copy-writer.js";
import { datasetImportLimits } from "./import-limits.js";
import { assertAppendAllowed } from "./import-append-policy.js";
import { ImportStageClock, measurePrismaWait, recordImportStage } from "./import-metrics.js";
import { importArtifactEnabled, importArtifactFor } from "./import-artifact.js";

type Claimed = {
  id: string; organizationId: string; datasetId: string; storageKey: string; storageVersionId: string;
  claimToken: string; claimedBy: string; materializationAttempts: number; activationMappingId: string;
  activationRequestedBy: string;
};
type Configuration = { leaseMilliseconds: number; heartbeatMilliseconds: number; retryDelayMilliseconds: number; maxAttempts?: number; transactionTimeoutMilliseconds?: number; writer?: "legacy" | "copy" };
type Plan = Awaited<ReturnType<NorthDatasetImportMaterializationWorker["plan"]>>;

/** Stable across attempts of the same import: rows already written by an earlier attempt are keyed by this ID. */
function createdFieldId(importId: string, mappingId: string, sourceOrdinal: number) {
  const hex = createHash("sha256").update(`${importId}:${mappingId}:${sourceOrdinal}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function mappingColumns(value: Prisma.JsonValue): DatasetImportMappingColumn[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("columns" in value) || !Array.isArray(value.columns))
    throw new DomainError(422, "IMPORT_MAPPING_INVALID", "Stored mapping is invalid");
  return value.columns as unknown as DatasetImportMappingColumn[];
}

export class NorthDatasetImportMaterializationWorker {
  constructor(private readonly workerId: string, private readonly materializer: DatasetImportMaterializer, private readonly configuration: Configuration, private readonly now = () => new Date()) {}

  private where(job: Claimed, now = this.now()) {
    return { id: job.id, organizationId: job.organizationId, datasetId: job.datasetId, status: "ACTIVATING" as const, claimedBy: job.claimedBy, claimToken: job.claimToken, claimExpiresAt: { gt: now } };
  }

  private async claim() {
    return transaction(async (tx) => {
      const now = this.now();
      const candidates = await tx.northDatasetImportJob.findMany({
        where: { status: { in: ["READY_TO_ACTIVATE", "ACTIVATING"] }, cancellationRequestedAt: null, activationMappingId: { not: null }, activationRequestedBy: { not: null }, storageVersionId: { not: null }, availableAt: { lte: now }, OR: [{ claimToken: null }, { claimExpiresAt: { lte: now } }] },
        orderBy: [{ availableAt: "asc" }, { createdAt: "asc" }, { id: "asc" }], take: 20,
      });
      for (const candidate of await preferIdleOrganizations(tx, "ACTIVATING", now, candidates)) {
        if (!candidate.storageVersionId || !candidate.activationMappingId || !candidate.activationRequestedBy) continue;
        if (candidate.materializationAttempts >= (this.configuration.maxAttempts ?? 3)) {
          const exhausted = await tx.northDatasetImportJob.updateMany({ where: { id: candidate.id, status: candidate.status, claimToken: candidate.claimToken, claimExpiresAt: candidate.claimExpiresAt }, data: { status: "FAILED", progress: 100, completedAt: now, lastErrorCode: "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED", claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
          if (exhausted.count) {
            await auditRepository.append(tx, { actorId: candidate.activationRequestedBy ?? undefined, organizationId: candidate.organizationId, action: "NORTH_DATASET_IMPORT_FAILED", targetType: "NorthDatasetImportJob", targetId: candidate.id, metadata: { datasetId: candidate.datasetId, reason: "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED", attempts: candidate.materializationAttempts } });
            return "EXHAUSTED" as const;
          }
          continue;
        }
        const claimToken = randomUUID();
        const claimed = await tx.northDatasetImportJob.updateMany({
          where: { id: candidate.id, organizationId: candidate.organizationId, datasetId: candidate.datasetId, status: candidate.status, materializationAttempts: candidate.materializationAttempts, claimToken: candidate.claimToken, claimExpiresAt: candidate.claimExpiresAt, cancellationRequestedAt: null },
          data: { status: "ACTIVATING", materializationAttempts: { increment: 1 }, claimedAt: now, claimExpiresAt: new Date(now.getTime() + this.configuration.leaseMilliseconds), claimedBy: this.workerId, claimToken, lastErrorCode: null },
        });
        if (claimed.count === 1) return { id: candidate.id, organizationId: candidate.organizationId, datasetId: candidate.datasetId, storageKey: candidate.storageKey, storageVersionId: candidate.storageVersionId, claimToken, claimedBy: this.workerId, materializationAttempts: candidate.materializationAttempts + 1, activationMappingId: candidate.activationMappingId, activationRequestedBy: candidate.activationRequestedBy } satisfies Claimed;
      }
      return null;
    });
  }

  private async withHeartbeat<T>(job: Claimed, work: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    let lost = false;
    let pending = Promise.resolve();
    const renew = () => { pending = pending.then(async () => {
      if (lost) return;
      const now = this.now();
      const result = await transaction((tx) => tx.northDatasetImportJob.updateMany({ where: { ...this.where(job, now), cancellationRequestedAt: null }, data: { claimExpiresAt: new Date(now.getTime() + this.configuration.leaseMilliseconds) } }));
      if (!result.count) { lost = true; controller.abort(new LeaseLostError()); }
    }); };
    const timer = setInterval(renew, this.configuration.heartbeatMilliseconds);
    // The work commits its own lease-fenced completion, so a trailing renewal would fail against the finished job.
    try { const result = await work(controller.signal); if (lost) throw new LeaseLostError(); return result; }
    finally { clearInterval(timer); await pending; }
  }

  private async plan(job: Claimed) {
    return transaction(async (tx) => {
      const mapping = await tx.northDatasetImportMappingVersion.findFirst({ where: { id: job.activationMappingId, importId: job.id, datasetId: job.datasetId, organizationId: job.organizationId } });
      if (!mapping) throw new DomainError(422, "IMPORT_MAPPING_INVALID", "Selected mapping is unavailable");
      const definitions = mappingColumns(mapping.definition);
      const mappedIds = definitions.filter((column): column is Extract<DatasetImportMappingColumn, { action: "MAP" }> => column.action === "MAP").map((column) => column.fieldId);
      const activeFields = await tx.northDatasetField.findMany({ where: { organizationId: job.organizationId, datasetId: job.datasetId, status: "ACTIVE" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      const byId = new Map(activeFields.map((field) => [field.id, field]));
      if (mappedIds.some((id) => !byId.has(id))) throw new DomainError(422, "IMPORT_MAPPING_FIELD_INVALID", "Mapped field is unavailable");
      const mappedSet = new Set(mappedIds);
      if (activeFields.some((field) => !mappedSet.has(field.id) && !field.nullable))
        throw new DomainError(422, "IMPORT_REQUIRED_FIELD_MISSING", "Import mapping omits an active non-nullable field");
      const created = definitions.filter((column): column is Extract<DatasetImportMappingColumn, { action: "CREATE" }> => column.action === "CREATE").map((column) => ({ ...column, fieldId: createdFieldId(job.id, mapping.id, column.sourceOrdinal) }));
      const createByOrdinal = new Map(created.map((column) => [column.sourceOrdinal, column]));
      const columns: MaterializationColumn[] = definitions.filter((column) => column.action !== "IGNORE").map((column) => {
        if (column.action === "CREATE") { const value = createByOrdinal.get(column.sourceOrdinal)!; return { sourceOrdinal: column.sourceOrdinal, action: "CREATE", fieldId: value.fieldId, canonicalType: column.canonicalType, nullable: column.nullable ?? true }; }
        const field = byId.get(column.fieldId)!;
        return { sourceOrdinal: column.sourceOrdinal, action: "MAP", fieldId: field.id, canonicalType: field.canonicalType, nullable: field.nullable };
      });
      const duplicates = mapping.definition && typeof mapping.definition === "object" && !Array.isArray(mapping.definition) && (mapping.definition as { duplicates?: unknown }).duplicates === "SKIP_EXACT" ? "SKIP_EXACT" as const : "KEEP" as const;
      // An import that already has staged rows is always finished by the writer that started it.
      const staged = await tx.northDatasetImportBatch.findFirst({ where: { importId: job.id, state: "STAGING" }, select: { id: true } });
      const writer = staged ? "copy" as const : this.configuration.writer ?? (process.env.NORTH_IMPORT_WRITER === "copy" ? "copy" as const : "legacy" as const);
      // T-007 step 2: the analysis artifact of the mapped sheet, only if its identity is exactly this job's.
      const stored = importArtifactEnabled() ? await tx.northDatasetImportJob.findUnique({ where: { id: job.id }, select: { artifact: true } }) : null;
      const artifact = importArtifactFor(stored?.artifact, job, mapping.sheetOrdinal);
      return { mapping, definitions, activeFields, created, columns, duplicates, writer, artifact };
    });
  }

  /** What the activation depends on. Undefined when the claim is no longer ours or the import was cancelled. */
  private async activationContext(tx: Transaction, job: Claimed, plan: Plan) {
    const current = await tx.northDatasetImportJob.findFirst({ where: this.where(job) });
    if (!current || current.cancellationRequestedAt) return undefined;
    const append = current.activationMode === "APPEND";
    // Re-checked inside the transaction: the request-time check cannot see a concurrent append.
    const nextPeriod = append ? await assertAppendAllowed(tx, { organizationId: job.organizationId, datasetId: job.datasetId, importId: job.id, checksum: current.declaredChecksum, periodStart: current.periodStart, periodEnd: current.periodEnd }) : null;
    const previous = append ? await tx.northDataset.findFirstOrThrow({ where: { id: job.datasetId, organizationId: job.organizationId }, select: { activeRevisionId: true } }) : null;
    if (append && plan.created.some((field) => field.nullable === false) && previous?.activeRevisionId)
      throw new DomainError(422, "IMPORT_APPEND_FIELD_NOT_NULLABLE", "New columns must be nullable because earlier periods do not have them");
    return { append, nextPeriod, previous };
  }

  private async createSchema(tx: Transaction, job: Claimed, plan: Plan) {
    for (const field of plan.created) await tx.northDatasetField.create({ data: { id: field.fieldId, organizationId: job.organizationId, datasetId: job.datasetId, key: field.key, displayName: field.displayName, canonicalType: field.canonicalType, nullable: field.nullable ?? true } });
    const activeFields = [...plan.activeFields, ...plan.created.map((field) => ({ id: field.fieldId, canonicalType: field.canonicalType, semanticType: null, nullable: field.nullable ?? true, status: "ACTIVE" as const }))];
    const nextSchema = (await tx.northDatasetSchemaVersion.aggregate({ where: { organizationId: job.organizationId, datasetId: job.datasetId }, _max: { version: true } }))._max.version ?? 0;
    const schema = await tx.northDatasetSchemaVersion.create({ data: { organizationId: job.organizationId, datasetId: job.datasetId, version: nextSchema + 1, createdBy: job.activationRequestedBy } });
    await tx.northDatasetSchemaVersionField.createMany({ data: activeFields.map((field, ordinal) => ({ organizationId: job.organizationId, datasetId: job.datasetId, schemaVersionId: schema.id, datasetFieldId: field.id, canonicalType: field.canonicalType, semanticType: field.semanticType ?? null, nullable: field.nullable, status: field.status ?? "ACTIVE", ordinal })) });
    return schema;
  }

  /** Revision, batch links, active pointer, job completion and audit for a batch that is already PUBLISHED in this transaction. */
  private async publishRevision(tx: Transaction, job: Claimed, plan: Plan, context: NonNullable<Awaited<ReturnType<NorthDatasetImportMaterializationWorker["activationContext"]>>>, input: { batchId: string; schemaVersionId: string; rows: number; skippedDuplicates: number }) {
    const { append, nextPeriod, previous } = context;
    const { batchId, schemaVersionId, rows } = input;
    const nextRevision = (await tx.northDatasetRevision.aggregate({ where: { organizationId: job.organizationId, datasetId: job.datasetId }, _max: { version: true } }))._max.version ?? 0;
    const revisionId = randomUUID();
    const baseRows = previous?.activeRevisionId ? (await tx.northDatasetRevision.findFirstOrThrow({ where: { id: previous.activeRevisionId }, select: { rowCount: true } })).rowCount : 0;
    await tx.northDatasetRevision.create({ data: { id: revisionId, organizationId: job.organizationId, datasetId: job.datasetId, schemaVersionId, version: nextRevision + 1, mode: append ? "APPEND" : "REPLACE_DATASET", rowCount: baseRows + rows, createdBy: job.activationRequestedBy } });
    // APPEND keeps every earlier batch of the active revision (same order) and adds the new one last; nothing is rewritten.
    const kept = previous?.activeRevisionId ? await tx.northDatasetRevisionBatch.findMany({ where: { revisionId: previous.activeRevisionId, organizationId: job.organizationId, datasetId: job.datasetId }, orderBy: { ordinal: "asc" } }) : [];
    if (kept.length) await tx.northDatasetRevisionBatch.createMany({ data: kept.map((entry) => ({ organizationId: job.organizationId, datasetId: job.datasetId, revisionId, batchId: entry.batchId, ordinal: entry.ordinal })) });
    await tx.northDatasetRevisionBatch.create({ data: { organizationId: job.organizationId, datasetId: job.datasetId, revisionId, batchId, ordinal: kept.length } });
    const published = await tx.northDataset.updateMany({ where: { id: job.datasetId, organizationId: job.organizationId }, data: { currentSchemaVersionId: schemaVersionId, activeRevisionId: revisionId, ...(nextPeriod ?? {}) } });
    if (published.count !== 1) throw new LeaseLostError();
    const completedAt = this.now();
    const completed = await tx.northDatasetImportJob.updateMany({ where: this.where(job, completedAt), data: { status: "SUCCEEDED", progress: 100, completedAt, claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
    if (completed.count !== 1) throw new LeaseLostError();
    await auditRepository.append(tx, { actorId: job.activationRequestedBy, organizationId: job.organizationId, action: "NORTH_DATASET_REVISION_ACTIVATED", targetType: "NorthDatasetRevision", targetId: revisionId, metadata: { datasetId: job.datasetId, importId: job.id, batchId, mode: append ? "APPEND" : "REPLACE_DATASET", rowCount: rows, duplicates: plan.duplicates, skippedDuplicates: input.skippedDuplicates } });
  }

  private recordParser(clock: ImportStageClock, stats: MaterializationStats | undefined) {
    if (!stats) return;
    clock.add("sandboxDownload", stats.downloadMs);
    if (stats.countMs) clock.add("countPass", stats.countMs);
    clock.add("streamPass", stats.streamMs);
    clock.add("decodeChildOutput", stats.decodeMs);
    clock.set({ childCpuMs: (stats.countChildCpuMs ?? 0) + (stats.streamChildCpuMs ?? 0), childMaxRssKiB: stats.childMaxRssKiB, fromArtifact: stats.fromArtifact });
  }

  /**
   * One transaction owns the whole activation: schema, batch, streamed rows, revision and the active pointer commit
   * together or not at all, so a failed or cancelled import never leaves a partial dataset visible. Rows are inserted as
   * the parser child emits them (bounded batches, real backpressure); nothing accumulates in memory.
   *
   * T-007: the workbook is parsed once. The row→batch foreign key is deferred to commit inside this transaction, so the
   * immutable batch is written after the rows with the exact row count and parser version of that single pass.
   */
  private async activate(job: Claimed, plan: Plan, signal: AbortSignal, clock: ImportStageClock) {
    const writes = { prismaWaitMs: 0, prismaWaitCpuMs: 0 };
    let bodyEnded = 0;
    const transactionStarted = performance.now();
    const activated = await transaction(async (tx) => {
      const prepareStarted = performance.now();
      const context = await this.activationContext(tx, job, plan);
      if (!context) return false;
      if (await tx.northDatasetImportBatch.findUnique({ where: { importId: job.id } })) throw new DomainError(409, "IMPORT_ALREADY_MATERIALIZED", "Import already has an immutable batch");
      const schema = await this.createSchema(tx, job, plan);
      clock.add("prepare", performance.now() - prepareStarted);
      const batchId = randomUUID();
      let ordinal = 0;
      let announced: number | undefined;
      await tx.$executeRaw`SET CONSTRAINTS "NorthDatasetRow_batch_fkey" DEFERRED`;
      const materializeStarted = performance.now();
      const parsed = await this.materializer.materialize(
        { storageKey: job.storageKey, storageVersionId: job.storageVersionId, sheetOrdinal: plan.mapping.sheetOrdinal, headerRow: plan.mapping.headerRow, columns: plan.columns, duplicates: plan.duplicates, signal, artifact: plan.artifact },
        {
          // Only called when a validating pass runs first (NORTH_IMPORT_VALIDATE_BEFORE_WRITE=true): a cross-check.
          async begin(summary) { announced = summary.rowCount; },
          async rows(batch) {
            const start = ordinal;
            await measurePrismaWait(writes, () => tx.northDatasetRow.createMany({ data: batch.map((values, index) => ({ id: randomUUID(), organizationId: job.organizationId, datasetId: job.datasetId, batchId, ordinal: start + index, values: values as Prisma.InputJsonValue })) }));
            ordinal += batch.length;
          },
        },
      );
      clock.add("materialize", performance.now() - materializeStarted);
      this.recordParser(clock, parsed.stats);
      clock.set({ rows: ordinal });
      if (parsed.rowCount !== ordinal || (announced !== undefined && announced !== ordinal)) throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
      const publishStarted = performance.now();
      await tx.northDatasetImportBatch.create({ data: { id: batchId, organizationId: job.organizationId, datasetId: job.datasetId, importId: job.id, schemaVersionId: schema.id, mappingVersionId: plan.mapping.id, sheetOrdinal: plan.mapping.sheetOrdinal, rowCount: ordinal, parserVersion: parsed.parserVersion } });
      await this.publishRevision(tx, job, plan, context, { batchId, schemaVersionId: schema.id, rows: ordinal, skippedDuplicates: parsed.skippedDuplicates ?? 0 });
      clock.add("publish", performance.now() - publishStarted);
      bodyEnded = performance.now();
      return true;
    }, { retries: 0, isolationLevel: "ReadCommitted", timeoutMilliseconds: this.configuration.transactionTimeoutMilliseconds ?? datasetImportLimits().materializationTimeoutMilliseconds + 120_000 });
    if (bodyEnded) clock.add("commit", performance.now() - bodyEnded);
    clock.add("transaction", performance.now() - transactionStarted);
    // insertWait runs inside streamPass (the child keeps parsing while the parent waits), which runs inside materialize,
    // which runs inside transaction: these are nested intervals, not a sum.
    clock.set({ prismaWaitMs: writes.prismaWaitMs, prismaWaitCpuMs: writes.prismaWaitCpuMs, concurrentParts: ["transaction", "materialize", "sandboxDownload", "countPass", "streamPass", "decodeChildOutput"] });
    return activated;
  }

  /**
   * NORTH_IMPORT_WRITER=copy (T-006, ADR-DE2-001 §6): rows go to an unpublished batch, one fenced transaction per block, and
   * a short transaction publishes it. Fields, schema, revision and the active pointer still appear together or not at all.
   */
  private async activateStaged(job: Claimed, plan: Plan, signal: AbortSignal, clock: ImportStageClock) {
    // Fail before writing anything; checked again when publishing.
    if (!await transaction((tx) => this.activationContext(tx, job, plan))) return false;
    const { columns, duplicates } = plan;
    const { sheetOrdinal, headerRow, id: mappingVersionId } = plan.mapping;
    const writer = await clock.part("stagingOpen", () => DatasetCopyWriter.open(job, { mappingVersionId, sheetOrdinal, headerRow, columns, duplicates }));
    try {
      const parsed = await clock.part("materialize", () => this.materializer.materialize({ storageKey: job.storageKey, storageVersionId: job.storageVersionId, sheetOrdinal, headerRow, columns, duplicates, signal, artifact: plan.artifact }, { rows: (batch) => writer.rows(batch) }));
      this.recordParser(clock, parsed.stats);
      const rows = await clock.part("stagingFinish", () => writer.finish());
      if (parsed.rowCount !== rows) throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
      clock.add("copy", writer.stats.copyMs);
      clock.add("copyWait", writer.stats.waitMs);
      clock.set({ rows, resumedAtRow: writer.stats.resumedAt, copyBlocks: writer.stats.blocks, concurrentParts: ["materialize", "sandboxDownload", "countPass", "streamPass", "decodeChildOutput", "copy", "copyWait", "stagingFinish"] });
      return await clock.part("publish", () => transaction(async (tx) => {
        const context = await this.activationContext(tx, job, plan);
        if (!context) return false;
        const schema = await this.createSchema(tx, job, plan);
        const published = await tx.northDatasetImportBatch.updateMany({ where: { id: writer.batchId, importId: job.id, state: "STAGING", rowCount: rows }, data: { state: "PUBLISHED", schemaVersionId: schema.id, parserVersion: parsed.parserVersion } });
        if (published.count !== 1) throw new LeaseLostError();
        await this.publishRevision(tx, job, plan, context, { batchId: writer.batchId, schemaVersionId: schema.id, rows, skippedDuplicates: parsed.skippedDuplicates ?? 0 });
        return true;
      }, { retries: 0, isolationLevel: "ReadCommitted", timeoutMilliseconds: 60_000 }));
    } finally {
      await writer.close();
    }
  }

  private async finish(job: Claimed, retryable: boolean, code: string) {
    return transaction(async (tx) => {
      const exhausted = job.materializationAttempts >= (this.configuration.maxAttempts ?? 3);
      const retry = retryable && !exhausted;
      const status = retry ? "READY_TO_ACTIVATE" : "FAILED";
      const result = await tx.northDatasetImportJob.updateMany({ where: this.where(job), data: { status, ...(retry ? { availableAt: new Date(this.now().getTime() + this.configuration.retryDelayMilliseconds), lastErrorCode: code } : { progress: 100, completedAt: this.now(), lastErrorCode: exhausted ? "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED" : code }), claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
      if (result.count) await auditRepository.append(tx, { actorId: job.activationRequestedBy, organizationId: job.organizationId, action: retry ? "NORTH_DATASET_IMPORT_MATERIALIZATION_BLOCKED" : "NORTH_DATASET_IMPORT_FAILED", targetType: "NorthDatasetImportJob", targetId: job.id, metadata: { datasetId: job.datasetId, reason: retry ? code : exhausted ? "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED" : code } });
      return result.count === 1;
    });
  }

  private async finalizeCancellation(job: Claimed) {
    return transaction(async (tx) => {
      const now = this.now();
      const result = await tx.northDatasetImportJob.updateMany({ where: { id: job.id, organizationId: job.organizationId, datasetId: job.datasetId, status: "CANCEL_REQUESTED", claimedBy: job.claimedBy, claimToken: job.claimToken }, data: { status: "CANCELLED", progress: 100, cancelledAt: now, completedAt: now, claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
      return result.count === 1;
    });
  }

  private async recoverExpiredCancellation() {
    return transaction(async (tx) => {
      const now = this.now();
      const candidate = await tx.northDatasetImportJob.findFirst({
        where: { status: "CANCEL_REQUESTED", activationMappingId: { not: null }, claimExpiresAt: { lte: now } },
        orderBy: [{ cancellationRequestedAt: "asc" }, { id: "asc" }],
      });
      if (!candidate) return false;
      const result = await tx.northDatasetImportJob.updateMany({
        where: { id: candidate.id, organizationId: candidate.organizationId, datasetId: candidate.datasetId, status: "CANCEL_REQUESTED", claimToken: candidate.claimToken, claimExpiresAt: candidate.claimExpiresAt },
        data: { status: "CANCELLED", progress: 100, cancelledAt: now, completedAt: now, claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null },
      });
      if (!result.count) return false;
      await auditRepository.append(tx, { organizationId: candidate.organizationId, action: "NORTH_DATASET_IMPORT_EXPIRED_CANCELLATION_RECOVERED", targetType: "NorthDatasetImportJob", targetId: candidate.id, metadata: { datasetId: candidate.datasetId, phase: "MATERIALIZATION" } });
      return true;
    });
  }

  async runOnce() {
    if (await this.recoverExpiredCancellation()) return "CANCELLED" as const;
    const job = await this.claim();
    if (!job) { await sweepUnpublishedBatch(); return "IDLE" as const; }
    if (job === "EXHAUSTED") return "FAILED" as const;
    const clock = new ImportStageClock("MATERIALIZATION", this.workerId, job.materializationAttempts);
    const outcome = await this.materializeClaimed(job, clock);
    await recordImportStage(job, clock.finish(outcome));
    return outcome;
  }

  private async materializeClaimed(job: Claimed, clock: ImportStageClock) {
    try {
      const plan = await clock.part("plan", () => this.plan(job));
      const activated = await this.withHeartbeat(job, (signal) => plan.writer === "copy" ? this.activateStaged(job, plan, signal, clock) : this.activate(job, plan, signal, clock));
      return activated ? "SUCCEEDED" as const : await this.finalizeCancellation(job) ? "CANCELLED" as const : "LEASE_LOST" as const;
    } catch (error) {
      if (error instanceof LeaseLostError || (error instanceof Error && error.name === "AbortError")) return await this.finalizeCancellation(job) ? "CANCELLED" as const : "LEASE_LOST" as const;
      if (process.env.NORTH_IMPORT_DEBUG) console.error("import materialization failed", error);
      const retryable = !(error instanceof DomainError) || error.statusCode >= 500;
      const code = error instanceof DomainError ? error.code : "IMPORT_MATERIALIZER_UNAVAILABLE";
      return await this.finish(job, retryable, code) ? retryable && job.materializationAttempts < (this.configuration.maxAttempts ?? 3) ? "READY_TO_ACTIVATE" as const : "FAILED" as const : await this.finalizeCancellation(job) ? "CANCELLED" as const : "LEASE_LOST" as const;
    }
  }
}
