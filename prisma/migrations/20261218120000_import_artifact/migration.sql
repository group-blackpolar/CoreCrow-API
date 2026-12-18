-- Data Engine V2 T-007 step 2: reference to the normalized row artifact (keys, versions, SHA-256). Additive and nullable.
ALTER TABLE "NorthDatasetImportJob" ADD COLUMN "artifact" JSONB;
