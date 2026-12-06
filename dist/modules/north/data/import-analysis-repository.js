export const northDatasetImportAnalysisRepository = {
    job(tx, organizationId, datasetId, importId) {
        return tx.northDatasetImportJob.findFirst({ where: { id: importId, organizationId, datasetId } });
    },
    analysis(tx, organizationId, datasetId, importId) {
        return tx.northDatasetImportAnalysis.findFirst({ where: { organizationId, datasetId, importId } });
    },
    mappings(tx, organizationId, datasetId, importId) {
        return tx.northDatasetImportMappingVersion.findMany({
            where: { organizationId, datasetId, importId }, orderBy: [{ version: "desc" }],
        });
    },
    mapping(tx, organizationId, datasetId, importId, mappingId) {
        return tx.northDatasetImportMappingVersion.findFirst({ where: { id: mappingId, organizationId, datasetId, importId } });
    },
    fields(tx, organizationId, datasetId, ids) {
        return tx.northDatasetField.findMany({ where: { organizationId, datasetId, id: { in: ids }, status: "ACTIVE" } });
    },
    fieldsByKeys(tx, organizationId, datasetId, keys) {
        return tx.northDatasetField.findMany({ where: { organizationId, datasetId, key: { in: keys } } });
    },
    nextMappingVersion(tx, importId) {
        return tx.northDatasetImportMappingVersion.aggregate({ where: { importId }, _max: { version: true } });
    },
    createMapping(tx, input) {
        return tx.northDatasetImportMappingVersion.create({ data: { ...input, definition: input.definition } });
    },
    createAnalysis(tx, input) {
        return tx.northDatasetImportAnalysis.create({ data: { ...input, workbook: input.workbook } });
    },
};
