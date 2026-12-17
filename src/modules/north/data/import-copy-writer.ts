import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { from as copyFrom } from "pg-copy-streams";
import { DomainError } from "../../../shared/errors.js";
import { transaction } from "../../../shared/transaction.js";
import type { MaterializationColumn, MaterializedRow } from "./import-materialization-parser.js";

/** The claim is no longer ours: another worker reclaimed the job, it was cancelled, or it already finished. */
export class LeaseLostError extends Error {}

export type StagingJob = { id: string; organizationId: string; datasetId: string; claimToken: string; storageVersionId: string };
export type StagingPlan = { mappingVersionId: string; sheetOrdinal: number; headerRow: number; columns: MaterializationColumn[]; duplicates: "KEEP" | "SKIP_EXACT" };

export const COPY_BLOCK_ROWS = 10_000;
const parserSource = createHash("sha256").update(readFileSync(new URL("./import-analysis-child.mjs", import.meta.url))).digest("hex");

/** Same hash = the parser would emit the same rows in the same order, so a retry can continue after the rows already written. */
function planHash(job: StagingJob, plan: StagingPlan) {
  return createHash("sha256").update(JSON.stringify([parserSource, job.storageVersionId, plan])).digest("hex");
}

/**
 * Writes the rows of one import into an unpublished batch with COPY, one block per transaction (ADR-DE2-001 §6).
 *
 * Each block commits its rows together with the checkpoint (the batch's `rowCount`), and only after PostgreSQL itself has
 * confirmed, with the job row locked until commit, that this worker still holds a live lease. A worker that lost it cannot
 * commit anything, whatever it believes; a retry resumes at the checkpoint and never repeats a row.
 */
export class DatasetCopyWriter {
  private block: string[] = [];
  private pending: Promise<void> = Promise.resolve();
  private seen = 0;
  readonly stats = { resumedAt: 0, blocks: 0, copyMs: 0, waitMs: 0 };

  private constructor(private readonly client: pg.Client, private readonly job: StagingJob, readonly batchId: string, private committed: number) {
    this.stats.resumedAt = committed;
  }

  static async open(job: StagingJob, plan: StagingPlan) {
    // The timeouts free the locks of a worker that froze in the middle of a block, so the next one can continue.
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000, keepAlive: true, statement_timeout: 120_000, idle_in_transaction_session_timeout: 60_000 });
    client.on("error", () => {}); // The failed query already rejects; without a listener a dropped connection ends the process.
    try {
      await client.connect();
      await client.query("BEGIN");
      const hash = planHash(job, plan);
      await client.query(
        `INSERT INTO "NorthDatasetImportBatch" ("id", "organizationId", "datasetId", "importId", "mappingVersionId", "sheetOrdinal", "rowCount", "parserVersion", "state", "planHash")
         VALUES ($1, $2, $3, $4, $5, $6, 0, 'staging', 'STAGING', $7) ON CONFLICT ("importId") DO NOTHING`,
        [randomUUID(), job.organizationId, job.datasetId, job.id, plan.mappingVersionId, plan.sheetOrdinal, hash],
      );
      const batch = (await client.query<{ id: string; state: string; rowCount: number; planHash: string | null }>(`SELECT "id", "state", "rowCount", "planHash" FROM "NorthDatasetImportBatch" WHERE "importId" = $1 FOR UPDATE`, [job.id])).rows[0]!;
      if (batch.state !== "STAGING") throw new DomainError(409, "IMPORT_ALREADY_MATERIALIZED", "Import already has an immutable batch");
      if (batch.planHash !== hash) {
        // The parser or the mapped fields changed since the last attempt: those rows cannot be continued.
        // ponytail: one DELETE (a deploy in the middle of an import is rare); delete by blocks if it ever gets slow.
        await client.query("SET LOCAL statement_timeout = '10min'");
        await client.query(`DELETE FROM "NorthDatasetRow" WHERE "batchId" = $1`, [batch.id]);
        await client.query(`UPDATE "NorthDatasetImportBatch" SET "rowCount" = 0, "planHash" = $2 WHERE "id" = $1`, [batch.id, hash]);
        batch.rowCount = 0;
      }
      const writer = new DatasetCopyWriter(client, job, batch.id, batch.rowCount);
      await writer.commitFenced();
      return writer;
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  }

  /** `FOR SHARE` until commit: nobody can reclaim, cancel or finish the job between this check and the commit. */
  private async commitFenced() {
    const held = await this.client.query(
      `SELECT 1 FROM "NorthDatasetImportJob" WHERE "id" = $1 AND "organizationId" = $2 AND "datasetId" = $3 AND "status" = 'ACTIVATING' AND "claimToken" = $4
         AND "cancellationRequestedAt" IS NULL AND "claimExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC' FOR SHARE`,
      [this.job.id, this.job.organizationId, this.job.datasetId, this.job.claimToken],
    );
    if (held.rowCount !== 1) throw new LeaseLostError();
    await this.client.query("COMMIT");
  }

  async rows(batch: MaterializedRow[]) {
    for (const values of batch) {
      const ordinal = this.seen++;
      if (ordinal < this.stats.resumedAt) continue;
      // COPY text format. JSON already escapes tabs and line breaks, so only its backslashes need doubling.
      this.block.push(`${randomUUID()}\t${this.job.organizationId}\t${this.job.datasetId}\t${this.batchId}\t${ordinal}\t${JSON.stringify(values).replaceAll("\\", "\\\\")}\n`);
    }
    if (this.block.length >= COPY_BLOCK_ROWS) await this.flush();
  }

  /** At most one block is in flight while the parser fills the next one; a failed block stops the parser at the next flush. */
  private async flush() {
    const started = performance.now();
    await this.pending;
    this.stats.waitMs += performance.now() - started;
    const block = this.block;
    this.block = [];
    this.pending = this.copy(block);
    this.pending.catch(() => {});
  }

  private async copy(block: string[]) {
    const started = performance.now();
    await this.client.query("BEGIN");
    const stream = this.client.query(copyFrom(`COPY "NorthDatasetRow" ("id", "organizationId", "datasetId", "batchId", "ordinal", "values") FROM STDIN`));
    await pipeline(Readable.from((function* () { for (let at = 0; at < block.length; at += 500) yield block.slice(at, at + 500).join(""); })()), stream);
    const checkpoint = await this.client.query(`UPDATE "NorthDatasetImportBatch" SET "rowCount" = "rowCount" + $3 WHERE "id" = $1 AND "state" = 'STAGING' AND "rowCount" = $2`, [this.batchId, this.committed, block.length]);
    if (stream.rowCount !== block.length || checkpoint.rowCount !== 1) throw new LeaseLostError();
    await this.commitFenced();
    this.committed += block.length;
    this.stats.blocks += 1;
    this.stats.copyMs += performance.now() - started;
  }

  /** Writes what is left and has PostgreSQL confirm that the batch holds exactly the ordinals 0..rows-1. */
  async finish() {
    if (this.block.length) await this.flush();
    const started = performance.now();
    await this.pending;
    this.stats.waitMs += performance.now() - started;
    const stored = (await this.client.query<{ rows: string; last: number | null }>(`SELECT COUNT(*) AS rows, MAX("ordinal") AS last FROM "NorthDatasetRow" WHERE "batchId" = $1`, [this.batchId])).rows[0]!;
    if (Number(stored.rows) !== this.seen || (stored.last ?? -1) !== this.seen - 1) throw new DomainError(503, "IMPORT_MATERIALIZER_UNAVAILABLE", "Stored rows do not match the workbook");
    return this.seen;
  }

  /** Closing the connection rolls back a block that did not commit. */
  async close() {
    await this.client.end().catch(() => {});
  }
}

/**
 * Deletes one block of rows of an import that failed or was cancelled before it was published. Nobody could ever read them,
 * and the lease check rejects any late write, because the job is already in a final state. Returns false when nothing is left.
 */
export async function sweepUnpublishedBatch() {
  return transaction(async (tx) => {
    await tx.$executeRaw`UPDATE "NorthDatasetImportBatch" b SET "state" = 'ABANDONED' FROM "NorthDatasetImportJob" j WHERE b."state" = 'STAGING' AND j."id" = b."importId" AND j."status" IN ('FAILED', 'CANCELLED')`;
    const [batch] = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "NorthDatasetImportBatch" WHERE "state" = 'ABANDONED' ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!batch) return false;
    const deleted = await tx.$executeRaw`DELETE FROM "NorthDatasetRow" WHERE "id" IN (SELECT "id" FROM "NorthDatasetRow" WHERE "batchId" = ${batch.id} LIMIT ${COPY_BLOCK_ROWS})`;
    if (!deleted) await tx.northDatasetImportBatch.delete({ where: { id: batch.id } });
    return true;
  }, { isolationLevel: "ReadCommitted", timeoutMilliseconds: 60_000 });
}
