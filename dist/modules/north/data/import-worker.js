import { createHash, randomUUID } from "node:crypto";
import { DomainError } from "../../../shared/errors.js";
import { transaction } from "../../../shared/transaction.js";
import { auditRepository } from "../../audit/repository.js";
import { validateUploadedDatasetImport } from "./import-policy.js";
import { northDatasetImportWorkerRepository as repo } from "./import-worker-repository.js";
class LeaseLostError extends Error {
}
function leaseIdentity(job, now) {
    return {
        id: job.id,
        organizationId: job.organizationId,
        datasetId: job.datasetId,
        workerId: job.claimedBy,
        claimToken: job.claimToken,
        now,
    };
}
export class NorthDatasetImportWorker {
    workerId;
    dependencies;
    appendAudit;
    now;
    constructor(workerId, dependencies) {
        this.workerId = workerId;
        this.dependencies = dependencies;
        this.appendAudit = dependencies.appendAudit ?? auditRepository.append;
        this.now = dependencies.now ?? (() => new Date());
    }
    async claim() {
        return transaction(async (tx) => {
            const now = this.now();
            const candidates = await repo.candidates(tx, now);
            for (const candidate of candidates) {
                if (candidate.attempts >= candidate.maxAttempts) {
                    const exhausted = await repo.failExpiredExhausted(tx, {
                        id: candidate.id,
                        organizationId: candidate.organizationId,
                        datasetId: candidate.datasetId,
                        expectedStatus: candidate.status,
                        expectedAttempts: candidate.attempts,
                        expectedClaimToken: candidate.claimToken,
                        expectedClaimExpiresAt: candidate.claimExpiresAt,
                        now,
                    });
                    if (exhausted.count === 1) {
                        await this.appendAudit(tx, {
                            organizationId: candidate.organizationId,
                            action: "NORTH_DATASET_IMPORT_FAILED",
                            targetType: "NorthDatasetImportJob",
                            targetId: candidate.id,
                            metadata: { datasetId: candidate.datasetId, reason: "IMPORT_RETRY_EXHAUSTED", attempts: candidate.attempts },
                        });
                        return "EXHAUSTED";
                    }
                    continue;
                }
                const claimToken = randomUUID();
                const result = await repo.claim(tx, {
                    id: candidate.id,
                    organizationId: candidate.organizationId,
                    datasetId: candidate.datasetId,
                    expectedStatus: candidate.status,
                    expectedAttempts: candidate.attempts,
                    expectedClaimToken: candidate.claimToken,
                    expectedClaimExpiresAt: candidate.claimExpiresAt,
                    workerId: this.workerId,
                    claimToken,
                    now,
                    expiresAt: new Date(now.getTime() + this.dependencies.configuration.leaseMilliseconds),
                });
                if (result.count !== 1)
                    continue;
                const claimed = await repo.find(tx, candidate.id, candidate.organizationId, candidate.datasetId);
                if (claimed?.claimToken === claimToken && claimed.claimedBy === this.workerId)
                    return claimed;
            }
            return null;
        });
    }
    async renew(job) {
        return transaction(async (tx) => {
            const now = this.now();
            const result = await repo.renew(tx, {
                ...leaseIdentity(job, now),
                expiresAt: new Date(now.getTime() + this.dependencies.configuration.leaseMilliseconds),
            });
            return result.count === 1;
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
                if (!(await this.renew(job))) {
                    lost = true;
                    controller.abort();
                }
            });
        };
        const timer = setInterval(renew, this.dependencies.configuration.heartbeatMilliseconds);
        try {
            const value = await work(controller.signal);
            renew();
            await pending;
            if (lost)
                throw new LeaseLostError();
            return value;
        }
        finally {
            clearInterval(timer);
            await pending;
        }
    }
    async verifyPrivateObject(job, signal) {
        const versionId = this.immutableVersionId(job);
        const metadata = await this.dependencies.storage.inspect(job.storageKey, versionId);
        if (metadata.versionId !== versionId)
            throw new DomainError(503, "IMPORT_STORAGE_IMMUTABILITY_UNAVAILABLE", "Dataset import storage did not return the pinned object version");
        const stream = await this.dependencies.storage.openPrivateRead(job.storageKey, versionId);
        const digest = createHash("sha256");
        const prefix = [];
        let size = 0;
        try {
            for await (const value of stream) {
                if (signal.aborted)
                    throw new LeaseLostError();
                const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
                size += chunk.byteLength;
                if (size > this.dependencies.configuration.maximumBytes || size > Number(job.declaredSize))
                    throw new DomainError(422, "IMPORT_SIZE_MISMATCH", "Uploaded import size does not match its declaration");
                digest.update(chunk);
                for (let index = 0; index < chunk.length && prefix.length < 64; index++)
                    prefix.push(chunk[index]);
            }
        }
        finally {
            stream.destroy();
        }
        validateUploadedDatasetImport(job, {
            size,
            mime: metadata.mime,
            checksum: digest.digest("hex"),
            prefix: Uint8Array.from(prefix),
        });
    }
    immutableVersionId(job) {
        if (!job.storageVersionId || job.storageVersionId === "null")
            throw new DomainError(503, "IMPORT_STORAGE_IMMUTABILITY_UNAVAILABLE", "Dataset import does not have a pinned immutable object version");
        return job.storageVersionId;
    }
    async progress(job, progress, scanStatus) {
        const count = await transaction(async (tx) => {
            const result = await repo.progress(tx, { ...leaseIdentity(job, this.now()), progress, scanStatus });
            return result.count;
        });
        if (count !== 1)
            throw new LeaseLostError();
    }
    async reject(job, errorCode, scanStatus) {
        return transaction(async (tx) => {
            const now = this.now();
            const result = await repo.reject(tx, { ...leaseIdentity(job, now), errorCode, scanStatus });
            if (result.count !== 1)
                return false;
            await this.appendAudit(tx, {
                organizationId: job.organizationId,
                action: "NORTH_DATASET_IMPORT_WORKER_REJECTED",
                targetType: "NorthDatasetImportJob",
                targetId: job.id,
                metadata: { datasetId: job.datasetId, reason: errorCode, scanStatus },
            });
            return true;
        });
    }
    async block(job, errorCode, scanStatus) {
        return transaction(async (tx) => {
            const now = this.now();
            const status = job.attempts >= job.maxAttempts ? "FAILED" : "SECURITY_BLOCKED";
            const result = await repo.block(tx, {
                ...leaseIdentity(job, now),
                status,
                scanStatus,
                errorCode,
                retryAt: new Date(now.getTime() + this.dependencies.configuration.retryDelayMilliseconds),
            });
            if (result.count !== 1)
                return false;
            await this.appendAudit(tx, {
                organizationId: job.organizationId,
                action: status === "FAILED" ? "NORTH_DATASET_IMPORT_FAILED" : "NORTH_DATASET_IMPORT_BLOCKED",
                targetType: "NorthDatasetImportJob",
                targetId: job.id,
                metadata: { datasetId: job.datasetId, reason: errorCode, attempt: job.attempts, maxAttempts: job.maxAttempts },
            });
            return true;
        });
    }
    async approve(job) {
        return transaction(async (tx) => {
            const now = this.now();
            const result = await repo.approve(tx, leaseIdentity(job, now));
            if (result.count !== 1)
                return false;
            await this.appendAudit(tx, {
                organizationId: job.organizationId,
                action: "NORTH_DATASET_IMPORT_SECURITY_APPROVED",
                targetType: "NorthDatasetImportJob",
                targetId: job.id,
                metadata: { datasetId: job.datasetId },
            });
            return true;
        });
    }
    async finalizeCancellation(job) {
        return transaction(async (tx) => {
            const now = this.now();
            const result = await repo.finalizeCancellation(tx, leaseIdentity(job, now));
            if (result.count !== 1)
                return false;
            await this.appendAudit(tx, {
                organizationId: job.organizationId,
                action: "NORTH_DATASET_IMPORT_CANCELLED_BY_WORKER",
                targetType: "NorthDatasetImportJob",
                targetId: job.id,
                metadata: { datasetId: job.datasetId },
            });
            return true;
        });
    }
    async recoverExpiredCancellation() {
        return transaction(async (tx) => {
            const now = this.now();
            const candidate = await repo.recoverExpiredCancellation(tx, now);
            if (!candidate)
                return false;
            const result = await repo.finalizeExpiredCancellation(tx, {
                id: candidate.id,
                organizationId: candidate.organizationId,
                datasetId: candidate.datasetId,
                expectedClaimToken: candidate.claimToken,
                expectedClaimExpiresAt: candidate.claimExpiresAt,
                now,
            });
            if (result.count !== 1)
                return false;
            await this.appendAudit(tx, {
                organizationId: candidate.organizationId,
                action: "NORTH_DATASET_IMPORT_EXPIRED_CANCELLATION_RECOVERED",
                targetType: "NorthDatasetImportJob",
                targetId: candidate.id,
                metadata: { datasetId: candidate.datasetId },
            });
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
            await this.withHeartbeat(job, (signal) => this.verifyPrivateObject(job, signal));
            await this.progress(job, 20, "SCANNING");
            const verdict = await this.withHeartbeat(job, (signal) => this.dependencies.scanner.scan({
                filename: job.filename,
                mime: job.declaredMime,
                size: Number(job.declaredSize),
                checksum: job.declaredChecksum,
                openPrivateRead: () => this.dependencies.storage.openPrivateRead(job.storageKey, this.immutableVersionId(job)),
                signal,
            }));
            if (verdict !== "APPROVED") {
                const scanStatus = verdict === "QUARANTINED" ? "QUARANTINED" : "REJECTED";
                if (!(await this.reject(job, verdict === "QUARANTINED" ? "IMPORT_QUARANTINED" : "IMPORT_MALWARE_REJECTED", scanStatus)))
                    throw new LeaseLostError();
                return "REJECTED";
            }
            await this.progress(job, 35, "APPROVED");
            await this.withHeartbeat(job, (signal) => this.dependencies.archiveValidator.validate({
                filename: job.filename,
                size: Number(job.declaredSize),
                checksum: job.declaredChecksum,
                openPrivateRead: () => this.dependencies.storage.openPrivateRead(job.storageKey, this.immutableVersionId(job)),
                signal,
            }));
            if (!(await this.approve(job)))
                throw new LeaseLostError();
            return "SECURITY_APPROVED";
        }
        catch (error) {
            if (error instanceof LeaseLostError) {
                if (await this.finalizeCancellation(job))
                    return "CANCELLED";
                return "LEASE_LOST";
            }
            if (error instanceof DomainError && error.statusCode === 422) {
                if (!(await this.reject(job, error.code, "REJECTED")))
                    return "LEASE_LOST";
                return "REJECTED";
            }
            const code = error instanceof DomainError ? error.code : "IMPORT_WORKER_ERROR";
            const scanStatus = code === "IMPORT_MALWARE_SCANNER_UNAVAILABLE" ? "UNAVAILABLE" : undefined;
            if (!(await this.block(job, code, scanStatus))) {
                if (await this.finalizeCancellation(job))
                    return "CANCELLED";
                return "LEASE_LOST";
            }
            return job.attempts >= job.maxAttempts ? "FAILED" : "BLOCKED";
        }
    }
}
