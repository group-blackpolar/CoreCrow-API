-- Data Engine V2 T-002: per-stage import measurements (additive, nullable, diagnostic only).
ALTER TABLE "NorthDatasetImportJob" ADD COLUMN "stageMetrics" JSONB;
