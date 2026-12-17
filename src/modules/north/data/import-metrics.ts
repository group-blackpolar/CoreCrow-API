import { prisma, Prisma } from "../../../lib/database.js";

/**
 * Per-stage import measurements (Data Engine V2 · T-002). Best effort: a failure to record never fails an import.
 *
 * What each number means, so nothing is attributed by subtraction:
 *  - wallMs: elapsed time of the stage on this worker.
 *  - processCpuMs: CPU of the WHOLE worker process during the stage. When `overlappingStages` > 1 another stage ran in the
 *    same process at the same time and shared that CPU, so the value is an upper bound, not this stage's own CPU.
 *  - childCpuMs / childMaxRssKiB: the sandboxed parser child's own resource usage (exact, one child per pass).
 *  - parts: named sub-intervals. Sequential parts add up to at most wallMs; parts listed in `concurrentParts` ran at the
 *    same time as others (for example the child parsing while the parent waits on PostgreSQL) and must not be summed.
 *  - prismaWaitMs: time the parent spent awaiting Prisma writes (client serialization + query engine + network + PostgreSQL);
 *    prismaWaitCpuMs is the worker process CPU burnt inside those awaits, so prismaWaitMs − prismaWaitCpuMs bounds the time
 *    spent waiting on the database from above, without claiming it was all PostgreSQL.
 * Queue time and the user's mapping time are not measured here: they come from the job's audit timestamps (see the
 * import timeline query in GBP.docs/DATA_ENGINE_V2/Benchmarks/scripts/import-timeline.sql).
 */
export type ImportStageName = "SECURITY" | "ANALYSIS" | "MATERIALIZATION";
export type ImportStageSample = {
  stage: ImportStageName;
  attempt: number;
  workerId: string;
  startedAt: string;
  wallMs: number;
  processCpuMs: number;
  overlappingStages: number;
  outcome: string;
  bytes?: number;
  rows?: number;
  childCpuMs?: number;
  childMaxRssKiB?: number;
  prismaWaitMs?: number;
  prismaWaitCpuMs?: number;
  /** COPY writer (T-006): first row written by this attempt and blocks committed by it. */
  resumedAtRow?: number;
  copyBlocks?: number;
  /** T-007 step 2: bytes of the artifact the analysis stored, and whether materialization read the artifact. */
  artifactBytes?: number;
  fromArtifact?: boolean;
  parts: Record<string, number>;
  concurrentParts?: string[];
};

const MAXIMUM_SAMPLES_PER_JOB = 64;
let activeStages = 0;

const cpuMs = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1000;
const round = (value: number) => Math.round(value * 10) / 10;

/** Measures one stage; `part()` times named sub-intervals, `set()` adds counters. */
export class ImportStageClock {
  private readonly started = performance.now();
  private readonly startedAt = new Date();
  private readonly cpu = process.cpuUsage();
  private maxOverlap: number;
  readonly sample: Omit<ImportStageSample, "wallMs" | "processCpuMs" | "outcome" | "startedAt" | "overlappingStages">;

  constructor(stage: ImportStageName, workerId: string, attempt: number) {
    activeStages += 1;
    this.maxOverlap = activeStages;
    this.sample = { stage, workerId, attempt, parts: {} };
  }

  private observe() { this.maxOverlap = Math.max(this.maxOverlap, activeStages); }

  async part<T>(name: string, work: () => Promise<T>): Promise<T> {
    this.observe();
    const start = performance.now();
    try { return await work(); } finally { this.add(name, performance.now() - start); this.observe(); }
  }

  add(name: string, milliseconds: number) { this.sample.parts[name] = round((this.sample.parts[name] ?? 0) + milliseconds); }

  set(values: Partial<Omit<ImportStageSample, "stage" | "workerId" | "attempt" | "parts">>) {
    this.observe();
    Object.assign(this.sample, Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)));
  }

  finish(outcome: string): ImportStageSample {
    this.observe();
    activeStages -= 1;
    return {
      ...this.sample,
      outcome,
      startedAt: this.startedAt.toISOString(),
      wallMs: round(performance.now() - this.started),
      processCpuMs: round(cpuMs(process.cpuUsage(this.cpu))),
      overlappingStages: this.maxOverlap,
    };
  }
}

/** Times an awaited write and the worker CPU spent inside it. */
export async function measurePrismaWait<T>(totals: { prismaWaitMs: number; prismaWaitCpuMs: number }, work: () => Promise<T>) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  try { return await work(); } finally {
    totals.prismaWaitMs += performance.now() - start;
    totals.prismaWaitCpuMs += cpuMs(process.cpuUsage(cpu));
  }
}

export function importStageMetricsEnabled(environment: NodeJS.ProcessEnv = process.env) {
  return environment.NORTH_IMPORT_STAGE_METRICS !== "false";
}

/** Appends the sample to the job (bounded) and writes one structured log line. Never throws. */
export async function recordImportStage(job: { id: string; organizationId: string }, sample: ImportStageSample) {
  if (!importStageMetricsEnabled()) return;
  const rounded = {
    ...sample,
    prismaWaitMs: sample.prismaWaitMs === undefined ? undefined : round(sample.prismaWaitMs),
    prismaWaitCpuMs: sample.prismaWaitCpuMs === undefined ? undefined : round(sample.prismaWaitCpuMs),
    childCpuMs: sample.childCpuMs === undefined ? undefined : round(sample.childCpuMs),
  };
  console.info(JSON.stringify({ event: "north.import.stage", importId: job.id, ...rounded }));
  try {
    await prisma.$executeRaw(Prisma.sql`
      UPDATE "NorthDatasetImportJob"
      SET "stageMetrics" = COALESCE("stageMetrics", '[]'::jsonb) || jsonb_build_array(${JSON.stringify(rounded)}::jsonb)
      WHERE "id" = ${job.id} AND "organizationId" = ${job.organizationId}
        AND jsonb_array_length(COALESCE("stageMetrics", '[]'::jsonb)) < ${MAXIMUM_SAMPLES_PER_JOB}`);
  } catch {
    // Metrics are diagnostic only.
  }
}
