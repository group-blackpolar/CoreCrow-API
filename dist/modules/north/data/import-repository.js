export const northDatasetImportRepository = {
    replay(tx, organizationId, requestedMembershipId, requestedBy, idempotencyKey) {
        return tx.northDatasetImportJob.findUnique({
            where: {
                organizationId_requestedMembershipId_requestedBy_idempotencyOperation_idempotencyKey: {
                    organizationId,
                    requestedMembershipId,
                    requestedBy,
                    idempotencyOperation: "DATASET_IMPORT_PREPARE",
                    idempotencyKey,
                },
            },
        });
    },
    create(tx, input) {
        return tx.northDatasetImportJob.create({
            data: { ...input, idempotencyOperation: "DATASET_IMPORT_PREPARE" },
        });
    },
    list(tx, organizationId, datasetId) {
        return tx.northDatasetImportJob.findMany({
            where: { organizationId, datasetId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 100,
        });
    },
    find(tx, organizationId, datasetId, importId) {
        return tx.northDatasetImportJob.findFirst({ where: { id: importId, organizationId, datasetId } });
    },
    confirm(tx, input) {
        return tx.northDatasetImportJob.updateMany({
            where: {
                id: input.importId,
                organizationId: input.organizationId,
                datasetId: input.datasetId,
                status: "AWAITING_UPLOAD",
            },
            data: {
                status: "SECURITY_PENDING",
                progress: 10,
                confirmedAt: input.confirmedAt,
                availableAt: input.confirmedAt,
                storageVersionId: input.storageVersionId,
                storageEtag: input.storageEtag,
            },
        });
    },
    reject(tx, organizationId, datasetId, importId, errorCode, completedAt) {
        return tx.northDatasetImportJob.updateMany({
            where: { id: importId, organizationId, datasetId, status: "AWAITING_UPLOAD" },
            data: { status: "REJECTED", progress: 100, lastErrorCode: errorCode, completedAt },
        });
    },
    cancel(tx, input) {
        return tx.northDatasetImportJob.updateMany({
            where: {
                id: input.importId,
                organizationId: input.organizationId,
                datasetId: input.datasetId,
                status: input.expectedStatus,
                claimedBy: input.expectedClaimedBy,
                claimExpiresAt: input.expectedClaimExpiresAt,
                claimToken: input.expectedClaimToken,
            },
            data: {
                status: input.status,
                cancellationRequestedAt: input.at,
                ...(input.status === "CANCELLED" ? {
                    cancelledAt: input.at,
                    completedAt: input.at,
                    progress: 100,
                    claimedAt: null,
                    claimExpiresAt: null,
                    claimedBy: null,
                    claimToken: null,
                } : {}),
            },
        });
    },
};
