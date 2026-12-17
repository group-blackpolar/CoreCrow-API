-- Data Engine V2 T-007: let the materialization transaction write rows before their immutable batch row, so the batch
-- carries the exact row count of a single parser pass. INITIALLY IMMEDIATE keeps the check unchanged for every other
-- statement; only a transaction that runs SET CONSTRAINTS ... DEFERRED waits until commit, and the check still runs.
-- Catalog-only change (no table scan, no revalidation).
ALTER TABLE "NorthDatasetRow" ALTER CONSTRAINT "NorthDatasetRow_batch_fkey" DEFERRABLE INITIALLY IMMEDIATE;
