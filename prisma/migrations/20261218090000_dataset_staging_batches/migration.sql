-- Data Engine V2 T-006: batches that are written block by block before they are published (ADR-DE2-001 §6).
-- Additive: every existing batch, and every batch of the legacy writer, is PUBLISHED. Catalog-only changes on a small
-- table; "NorthDatasetRow" is not touched or locked (its triggers keep calling the same function).
-- Rollback: set NORTH_IMPORT_WRITER=legacy, wait until no batch is STAGING or ABANDONED, then re-create the function from
-- 20261014130000_north_dataset_erase_guc. The columns can stay.
CREATE TYPE "NorthDatasetBatchState" AS ENUM ('STAGING', 'PUBLISHED', 'ABANDONED');
ALTER TABLE "NorthDatasetImportBatch"
  ADD COLUMN "state" "NorthDatasetBatchState" NOT NULL DEFAULT 'PUBLISHED',
  ADD COLUMN "planHash" TEXT,
  ALTER COLUMN "schemaVersionId" DROP NOT NULL,
  ADD CONSTRAINT "NorthDatasetImportBatch_published_schema_check" CHECK ("state" <> 'PUBLISHED' OR "schemaVersionId" IS NOT NULL);

-- Published data stays append-only exactly as before. The only exceptions are for a batch nobody has ever been able to
-- read: a STAGING batch may advance (never change identity), and the rows of a batch that is not PUBLISHED may be deleted.
CREATE OR REPLACE FUNCTION reject_north_dataset_schema_snapshot_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('corecrow.allow_dataset_erase', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME = 'NorthDatasetImportBatch' THEN
    IF TG_OP = 'DELETE' THEN
      IF OLD."state" = 'ABANDONED' THEN RETURN OLD; END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD."state" = 'STAGING'
        AND (NEW."id", NEW."organizationId", NEW."datasetId", NEW."importId", NEW."mappingVersionId", NEW."sheetOrdinal", NEW."createdAt")
          = (OLD."id", OLD."organizationId", OLD."datasetId", OLD."importId", OLD."mappingVersionId", OLD."sheetOrdinal", OLD."createdAt")
      THEN RETURN NEW; END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'NorthDatasetRow' AND TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "NorthDatasetImportBatch" b WHERE b."id" = OLD."batchId" AND b."state" <> 'PUBLISHED') THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'North dataset schema snapshots are append-only';
END;
$$ LANGUAGE plpgsql;

-- Invisibility is enforced by the database: queries start from revision links, and only a PUBLISHED batch can be linked.
CREATE FUNCTION require_published_north_dataset_batch() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "NorthDatasetImportBatch" b WHERE b."id" = NEW."batchId" AND b."state" = 'PUBLISHED') THEN
    RAISE EXCEPTION 'North dataset revisions can only list published batches';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "NorthDatasetRevisionBatch_require_published" BEFORE INSERT ON "NorthDatasetRevisionBatch"
  FOR EACH ROW EXECUTE FUNCTION require_published_north_dataset_batch();
