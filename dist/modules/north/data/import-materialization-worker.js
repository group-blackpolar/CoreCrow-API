import { randomUUID } from "node:crypto";
import { DomainError } from "../../../shared/errors.js";
import { transaction } from "../../../shared/transaction.js";
import { auditRepository } from "../../audit/repository.js";
import { datasetImportLimits } from "./import-limits.js";
import { assertAppendAllowed } from "./import-append-policy.js";
class LeaseLostError extends Error {
}
function mappingColumns(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !("columns" in value) || !Array.isArray(value.columns))
        throw new DomainError(422, "IMPORT_MAPPING_INVALID", "Stored mapping is invalid");
    return value.columns;
}
export class NorthDatasetImportMaterializationWorker {
    workerId;
    materializer;
    configuration;
    now;
    constructor(workerId, materializer, configuration, now = () => new Date()) {
        this.workerId = workerId;
        this.materializer = materializer;
        this.configuration = configuration;
        this.now = now;
    }
    where(job, now = this.now()) {
        return { id: job.id, organizationId: job.organizationId, datasetId: job.datasetId, status: "ACTIVATING", claimedBy: job.claimedBy, claimToken: job.claimToken, claimExpiresAt: { gt: now } };
    }
    async claim() {
        return transaction(async (tx) => {
            const now = this.now();
            const candidates = await tx.northDatasetImportJob.findMany({
                where: { status: { in: ["READY_TO_ACTIVATE", "ACTIVATING"] }, cancellationRequestedAt: null, activationMappingId: { not: null }, activationRequestedBy: { not: null }, storageVersionId: { not: null }, availableAt: { lte: now }, OR: [{ claimToken: null }, { claimExpiresAt: { lte: now } }] },
                orderBy: [{ availableAt: "asc" }, { createdAt: "asc" }, { id: "asc" }], take: 20,
            });
            for (const candidate of candidates) {
                if (!candidate.storageVersionId || !candidate.activationMappingId || !candidate.activationRequestedBy)
                    continue;
                if (candidate.materializationAttempts >= (this.configuration.maxAttempts ?? 3)) {
                    const exhausted = await tx.northDatasetImportJob.updateMany({ where: { id: candidate.id, status: candidate.status, claimToken: candidate.claimToken, claimExpiresAt: candidate.claimExpiresAt }, data: { status: "FAILED", progress: 100, completedAt: now, lastErrorCode: "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED", claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
                    if (exhausted.count) {
                        await auditRepository.append(tx, { actorId: candidate.activationRequestedBy ?? undefined, organizationId: candidate.organizationId, action: "NORTH_DATASET_IMPORT_FAILED", targetType: "NorthDatasetImportJob", targetId: candidate.id, metadata: { datasetId: candidate.datasetId, reason: "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED", attempts: candidate.materializationAttempts } });
                        return "EXHAUSTED";
                    }
                    continue;
                }
                const claimToken = randomUUID();
                const claimed = await tx.northDatasetImportJob.updateMany({
                    where: { id: candidate.id, organizationId: candidate.organizationId, datasetId: candidate.datasetId, status: candidate.status, materializationAttempts: candidate.materializationAttempts, claimToken: candidate.claimToken, claimExpiresAt: candidate.claimExpiresAt, cancellationRequestedAt: null },
                    data: { status: "ACTIVATING", materializationAttempts: { increment: 1 }, claimedAt: now, claimExpiresAt: new Date(now.getTime() + this.configuration.leaseMilliseconds), claimedBy: this.workerId, claimToken, lastErrorCode: null },
                });
                if (claimed.count === 1)
                    return { id: candidate.id, organizationId: candidate.organizationId, datasetId: candidate.datasetId, storageKey: candidate.storageKey, storageVersionId: candidate.storageVersionId, claimToken, claimedBy: this.workerId, materializationAttempts: candidate.materializationAttempts + 1, activationMappingId: candidate.activationMappingId, activationRequestedBy: candidate.activationRequestedBy };
            }
            return null;
        });
    }
    async withHeartbeat(job, work) {
        const controller = new AbortController();
        let lost = false;
        let pending = Promise.resolve();
        const renew = () => {
            pending = pending.then(async () => {
                if (lost)
                    return;
                const now = this.now();
                const result = await transaction((tx) => tx.northDatasetImportJob.updateMany({ where: { ...this.where(job, now), cancellationRequestedAt: null }, data: { claimExpiresAt: new Date(now.getTime() + this.configuration.leaseMilliseconds) } }));
                if (!result.count) {
                    lost = true;
                    controller.abort(new LeaseLostError());
                }
            });
        };
        const timer = setInterval(renew, this.configuration.heartbeatMilliseconds);
        // The work commits its own lease-fenced completion, so a trailing renewal would fail against the finished job.
        try {
            const result = await work(controller.signal);
            if (lost)
                throw new LeaseLostError();
            return result;
        }
        finally {
            clearInterval(timer);
            await pending;
        }
    }
    async plan(job) {
        return transaction(async (tx) => {
            const mapping = await tx.northDatasetImportMappingVersion.findFirst({ where: { id: job.activationMappingId, importId: job.id, datasetId: job.datasetId, organizationId: job.organizationId } });
            if (!mapping)
                throw new DomainError(422, "IMPORT_MAPPING_INVALID", "Selected mapping is unavailable");
            const definitions = mappingColumns(mapping.definition);
            const mappedIds = definitions.filter((column) => column.action === "MAP").map((column) => column.fieldId);
            const activeFields = await tx.northDatasetField.findMany({ where: { organizationId: job.organizationId, datasetId: job.datasetId, status: "ACTIVE" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
            const byId = new Map(activeFields.map((field) => [field.id, field]));
            if (mappedIds.some((id) => !byId.has(id)))
                throw new DomainError(422, "IMPORT_MAPPING_FIELD_INVALID", "Mapped field is unavailable");
            const mappedSet = new Set(mappedIds);
            if (activeFields.some((field) => !mappedSet.has(field.id) && !field.nullable))
                throw new DomainError(422, "IMPORT_REQUIRED_FIELD_MISSING", "Import mapping omits an active non-nullable field");
            const created = definitions.filter((column) => column.action === "CREATE").map((column) => ({ ...column, fieldId: randomUUID() }));
            const createByOrdinal = new Map(created.map((column) => [column.sourceOrdinal, column]));
            const columns = definitions.filter((column) => column.action !== "IGNORE").map((column) => {
                if (column.action === "CREATE") {
                    const value = createByOrdinal.get(column.sourceOrdinal);
                    return { sourceOrdinal: column.sourceOrdinal, action: "CREATE", fieldId: value.fieldId, canonicalType: column.canonicalType, nullable: column.nullable ?? true };
                }
                const field = byId.get(column.fieldId);
                return { sourceOrdinal: column.sourceOrdinal, action: "MAP", fieldId: field.id, canonicalType: field.canonicalType, nullable: field.nullable };
            });
            const duplicates = mapping.definition && typeof mapping.definition === "object" && !Array.isArray(mapping.definition) && mapping.definition.duplicates === "SKIP_EXACT" ? "SKIP_EXACT" : "KEEP";
            return { mapping, definitions, activeFields, created, columns, duplicates };
        });
    }
    /**
     * One transaction owns the whole activation: schema, batch, streamed rows, revision and the active pointer commit
     * together or not at all, so a failed or cancelled import never leaves a partial dataset visible. Rows are inserted as
     * the parser child emits them (bounded batches, real backpressure); nothing accumulates in memory.
     */
    async activate(job, plan, signal) {
        return transaction(async (tx) => {
            const current = await tx.northDatasetImportJob.findFirst({ where: this.where(job) });
            if (!current || current.cancellationRequestedAt)
                return false;
            const append = current.activationMode === "APPEND";
            // Re-checked inside the transaction: the request-time check cannot see a concurrent append.
            const nextPeriod = append ? await assertAppendAllowed(tx, { organizationId: job.organizationId, datasetId: job.datasetId, importId: job.id, checksum: current.declaredChecksum, periodStart: current.periodStart, periodEnd: current.periodEnd }) : null;
            const previous = append ? await tx.northDataset.findFirstOrThrow({ where: { id: job.datasetId, organizationId: job.organizationId }, select: { activeRevisionId: true } }) : null;
            if (append && plan.created.some((field) => field.nullable === false) && previous?.activeRevisionId)
                throw new DomainError(422, "IMPORT_APPEND_FIELD_NOT_NULLABLE", "New columns must be nullable because earlier periods do not have them");
            if (await tx.northDatasetImportBatch.findUnique({ where: { importId: job.id } }))
                throw new DomainError(409, "IMPORT_ALREADY_MATERIALIZED", "Import already has an immutable batch");
            for (const field of plan.created)
                await tx.northDatasetField.create({ data: { id: field.fieldId, organizationId: job.organizationId, datasetId: job.datasetId, key: field.key, displayName: field.displayName, canonicalType: field.canonicalType, nullable: field.nullable ?? true } });
            const activeFields = [...plan.activeFields, ...plan.created.map((field) => ({ id: field.fieldId, canonicalType: field.canonicalType, semanticType: null, nullable: field.nullable ?? true, status: "ACTIVE" }))];
            const nextSchema = (await tx.northDatasetSchemaVersion.aggregate({ where: { organizationId: job.organizationId, datasetId: job.datasetId }, _max: { version: true } }))._max.version ?? 0;
            const schema = await tx.northDatasetSchemaVersion.create({ data: { organizationId: job.organizationId, datasetId: job.datasetId, version: nextSchema + 1, createdBy: job.activationRequestedBy } });
            await tx.northDatasetSchemaVersionField.createMany({ data: activeFields.map((field, ordinal) => ({ organizationId: job.organizationId, datasetId: job.datasetId, schemaVersionId: schema.id, datasetFieldId: field.id, canonicalType: field.canonicalType, semanticType: field.semanticType ?? null, nullable: field.nullable, status: field.status ?? "ACTIVE", ordinal })) });
            const batchId = randomUUID();
            let ordinal = 0;
            let rowCount = 0;
            let skippedDuplicates = 0;
            const parsed = await this.materializer.materialize({ storageKey: job.storageKey, storageVersionId: job.storageVersionId, sheetOrdinal: plan.mapping.sheetOrdinal, headerRow: plan.mapping.headerRow, columns: plan.columns, duplicates: plan.duplicates, signal }, {
                // Batches are append-only, so the exact count from the validating pass is known before the first insert.
                async begin(summary) {
                    rowCount = summary.rowCount;
                    skippedDuplicates = summary.skippedDuplicates;
                    await tx.northDatasetImportBatch.create({ data: { id: batchId, organizationId: job.organizationId, datasetId: job.datasetId, importId: job.id, schemaVersionId: schema.id, mappingVersionId: plan.mapping.id, sheetOrdinal: plan.mapping.sheetOrdinal, rowCount: summary.rowCount, parserVersion: summary.parserVersion } });
                },
                async rows(batch) {
                    const start = ordinal;
                    await tx.northDatasetRow.createMany({ data: batch.map((values, index) => ({ id: randomUUID(), organizationId: job.organizationId, datasetId: job.datasetId, batchId, ordinal: start + index, values: values })) });
                    ordinal += batch.length;
                },
            });
            if (parsed.rowCount !== ordinal || rowCount !== ordinal)
                throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Workbook materializer is unavailable");
            const nextRevision = (await tx.northDatasetRevision.aggregate({ where: { organizationId: job.organizationId, datasetId: job.datasetId }, _max: { version: true } }))._max.version ?? 0;
            const revisionId = randomUUID();
            const baseRows = previous?.activeRevisionId ? (await tx.northDatasetRevision.findFirstOrThrow({ where: { id: previous.activeRevisionId }, select: { rowCount: true } })).rowCount : 0;
            await tx.northDatasetRevision.create({ data: { id: revisionId, organizationId: job.organizationId, datasetId: job.datasetId, schemaVersionId: schema.id, version: nextRevision + 1, mode: append ? "APPEND" : "REPLACE_DATASET", rowCount: baseRows + ordinal, createdBy: job.activationRequestedBy } });
            // APPEND keeps every earlier batch of the active revision (same order) and adds the new one last; nothing is rewritten.
            const kept = previous?.activeRevisionId ? await tx.northDatasetRevisionBatch.findMany({ where: { revisionId: previous.activeRevisionId, organizationId: job.organizationId, datasetId: job.datasetId }, orderBy: { ordinal: "asc" } }) : [];
            if (kept.length)
                await tx.northDatasetRevisionBatch.createMany({ data: kept.map((entry) => ({ organizationId: job.organizationId, datasetId: job.datasetId, revisionId, batchId: entry.batchId, ordinal: entry.ordinal })) });
            await tx.northDatasetRevisionBatch.create({ data: { organizationId: job.organizationId, datasetId: job.datasetId, revisionId, batchId, ordinal: kept.length } });
            const published = await tx.northDataset.updateMany({ where: { id: job.datasetId, organizationId: job.organizationId }, data: { currentSchemaVersionId: schema.id, activeRevisionId: revisionId, ...(nextPeriod ?? {}) } });
            if (published.count !== 1)
                throw new LeaseLostError();
            const completedAt = this.now();
            const completed = await tx.northDatasetImportJob.updateMany({ where: this.where(job, completedAt), data: { status: "SUCCEEDED", progress: 100, completedAt, claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
            if (completed.count !== 1)
                throw new LeaseLostError();
            await auditRepository.append(tx, { actorId: job.activationRequestedBy, organizationId: job.organizationId, action: "NORTH_DATASET_REVISION_ACTIVATED", targetType: "NorthDatasetRevision", targetId: revisionId, metadata: { datasetId: job.datasetId, importId: job.id, batchId, mode: append ? "APPEND" : "REPLACE_DATASET", rowCount: ordinal, duplicates: plan.duplicates, skippedDuplicates } });
            return true;
        }, { retries: 0, isolationLevel: "ReadCommitted", timeoutMilliseconds: this.configuration.transactionTimeoutMilliseconds ?? datasetImportLimits().materializationTimeoutMilliseconds + 120_000 });
    }
    async finish(job, retryable, code) {
        return transaction(async (tx) => {
            const exhausted = job.materializationAttempts >= (this.configuration.maxAttempts ?? 3);
            const retry = retryable && !exhausted;
            const status = retry ? "READY_TO_ACTIVATE" : "FAILED";
            const result = await tx.northDatasetImportJob.updateMany({ where: this.where(job), data: { status, ...(retry ? { availableAt: new Date(this.now().getTime() + this.configuration.retryDelayMilliseconds), lastErrorCode: code } : { progress: 100, completedAt: this.now(), lastErrorCode: exhausted ? "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED" : code }), claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
            if (result.count)
                await auditRepository.append(tx, { actorId: job.activationRequestedBy, organizationId: job.organizationId, action: retry ? "NORTH_DATASET_IMPORT_MATERIALIZATION_BLOCKED" : "NORTH_DATASET_IMPORT_FAILED", targetType: "NorthDatasetImportJob", targetId: job.id, metadata: { datasetId: job.datasetId, reason: retry ? code : exhausted ? "IMPORT_MATERIALIZATION_RETRY_EXHAUSTED" : code } });
            return result.count === 1;
        });
    }
    async finalizeCancellation(job) {
        return transaction(async (tx) => {
            const now = this.now();
            const result = await tx.northDatasetImportJob.updateMany({ where: { id: job.id, organizationId: job.organizationId, datasetId: job.datasetId, status: "CANCEL_REQUESTED", claimedBy: job.claimedBy, claimToken: job.claimToken }, data: { status: "CANCELLED", progress: 100, cancelledAt: now, completedAt: now, claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null } });
            return result.count === 1;
        });
    }
    async recoverExpiredCancellation() {
        return transaction(async (tx) => {
            const now = this.now();
            const candidate = await tx.northDatasetImportJob.findFirst({
                where: { status: "CANCEL_REQUESTED", activationMappingId: { not: null }, claimExpiresAt: { lte: now } },
                orderBy: [{ cancellationRequestedAt: "asc" }, { id: "asc" }],
            });
            if (!candidate)
                return false;
            const result = await tx.northDatasetImportJob.updateMany({
                where: { id: candidate.id, organizationId: candidate.organizationId, datasetId: candidate.datasetId, status: "CANCEL_REQUESTED", claimToken: candidate.claimToken, claimExpiresAt: candidate.claimExpiresAt },
                data: { status: "CANCELLED", progress: 100, cancelledAt: now, completedAt: now, claimedAt: null, claimExpiresAt: null, claimedBy: null, claimToken: null },
            });
            if (!result.count)
                return false;
            await auditRepository.append(tx, { organizationId: candidate.organizationId, action: "NORTH_DATASET_IMPORT_EXPIRED_CANCELLATION_RECOVERED", targetType: "NorthDatasetImportJob", targetId: candidate.id, metadata: { datasetId: candidate.datasetId, phase: "MATERIALIZATION" } });
            return true;
        });
    }
    async runOnce() {
        if (await this.recoverExpiredCancellation())
            return "CANCELLED";
        const job = await this.claim();
        if (!job)
            return "IDLE";
        if (job === "EXHAUSTED")
            return "FAILED";
        try {
            const plan = await this.plan(job);
            const activated = await this.withHeartbeat(job, (signal) => this.activate(job, plan, signal));
            return activated ? "SUCCEEDED" : await this.finalizeCancellation(job) ? "CANCELLED" : "LEASE_LOST";
        }
        catch (error) {
            if (error instanceof LeaseLostError || (error instanceof Error && error.name === "AbortError"))
                return await this.finalizeCancellation(job) ? "CANCELLED" : "LEASE_LOST";
            if (process.env.NORTH_IMPORT_DEBUG)
                console.error("import materialization failed", error);
            const retryable = !(error instanceof DomainError) || error.statusCode >= 500;
            const code = error instanceof DomainError ? error.code : "IMPORT_MATERIALIZER_UNAVAILABLE";
            return await this.finish(job, retryable, code) ? retryable && job.materializationAttempts < (this.configuration.maxAttempts ?? 3) ? "READY_TO_ACTIVATE" : "FAILED" : await this.finalizeCancellation(job) ? "CANCELLED" : "LEASE_LOST";
        }
    }
}
