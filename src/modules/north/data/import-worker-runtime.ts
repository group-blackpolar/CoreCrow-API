import { IMPORT_MAX_BYTES_CEILING, IMPORT_MAX_BYTES_DEFAULT } from "./import-config.js";
import { hostname } from "node:os";
import { NorthDatasetImportWorker, type DatasetImportWorkerConfiguration } from "./import-worker.js";
import { SecureXlsxArchiveValidator } from "./import-archive-validator.js";
import { datasetImportMalwareScannerFromEnvironment } from "./import-malware-scanner.js";
import { datasetImportStorageFromEnvironment } from "./import-storage.js";
import { NorthDatasetImportAnalysisWorker } from "./import-analysis-worker.js";
import { StreamingDatasetImportAnalyzer, type DatasetImportAnalyzer } from "./import-analysis-parser.js";
import type { ObjectStorage } from "../../../infrastructure/object-storage.js";
import type { DatasetImportMalwareScanner } from "./import-malware-scanner.js";
import type { DatasetImportArchiveValidator } from "./import-archive-validator.js";
import { NorthDatasetImportMaterializationWorker } from "./import-materialization-worker.js";
import { StreamingDatasetImportMaterializer, type DatasetImportMaterializer } from "./import-materialization-parser.js";
import { sweepImportArtifacts } from "./import-artifact.js";


export type DatasetImportLane = "security" | "analysis" | "materialization";

export type DatasetImportWorkerRuntimeConfiguration = {
  workerId: string;
  pollMilliseconds: number;
  worker: DatasetImportWorkerConfiguration;
  /** "lanes" (default): each stage polls on its own; "serial": the original single loop, kept as a rollback switch. */
  loops?: "lanes" | "serial";
  /** Concurrent jobs per stage in this process; 0 turns a stage off (so stages can later run in separate containers). */
  concurrency?: Record<DatasetImportLane, number>;
  /** Global budget: jobs this process works on at the same time across every lane, so independent lanes cannot saturate
   * the host (each job is CPU-heavy: parser child, Prisma serialization, hashing). */
  maxActiveJobs?: number;
};

export type DatasetImportWorkerRunner = {
  runOnce(): Promise<string>;
};

export type DatasetImportWorkerRuntime = DatasetImportWorkerRunner & {
  lanes: Array<{ lane: DatasetImportLane; slot: number; runner: DatasetImportWorkerRunner }>;
};

export type DatasetImportWorkerLoopHooks = {
  onResult?: (result: string) => void;
  onError?: () => void;
};

export type DatasetImportWorkerRuntimeDependencies = {
  storage?: ObjectStorage;
  scanner?: DatasetImportMalwareScanner;
  archiveValidator?: DatasetImportArchiveValidator;
  analyzer?: DatasetImportAnalyzer;
  materializer?: DatasetImportMaterializer;
};

function configurationError(name: string, reason: string): never {
  throw new Error(`Dataset import worker configuration ${name} ${reason}`);
}

function required(environment: NodeJS.ProcessEnv, name: string) {
  const value = environment[name]?.trim();
  if (!value) configurationError(name, "is required");
  return value;
}

function integer(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const raw = environment[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    configurationError(name, `must be an integer between ${minimum} and ${maximum}`);
  return value;
}

function optionalBoolean(environment: NodeJS.ProcessEnv, name: string) {
  const value = environment[name];
  if (value === undefined || value === "") return;
  if (value !== "true" && value !== "false") configurationError(name, "must be true or false");
}

function validateEndpoint(environment: NodeJS.ProcessEnv) {
  const value = environment.NORTH_DATA_IMPORT_S3_ENDPOINT?.trim();
  if (!value) return;
  try {
    const endpoint = new URL(value);
    if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") throw new Error();
  } catch {
    configurationError("NORTH_DATA_IMPORT_S3_ENDPOINT", "must be an HTTP(S) URL");
  }
}

function validateScannerEndpoint(environment: NodeJS.ProcessEnv) {
  const socketPath = (environment.CORECROW_CLAMAV_SOCKET ?? environment.NORTH_DATA_IMPORT_CLAMAV_SOCKET)?.trim();
  const host = (environment.CORECROW_CLAMAV_HOST ?? environment.NORTH_DATA_IMPORT_CLAMAV_HOST)?.trim();
  const port = (environment.CORECROW_CLAMAV_PORT ?? environment.NORTH_DATA_IMPORT_CLAMAV_PORT)?.trim();
  if (socketPath && (host || port))
    configurationError("ClamAV endpoint", "must use either a socket or host and port, not both");
  if (!socketPath && !host) configurationError("ClamAV endpoint", "is required");
  if (host && !port) configurationError("CORECROW_CLAMAV_PORT", "is required with the host");
  if (!host && port) configurationError("CORECROW_CLAMAV_HOST", "is required with the port");
  if (port) {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535)
      configurationError("CORECROW_CLAMAV_PORT", "must be an integer between 1 and 65535");
  }
}

export function datasetImportWorkerRuntimeConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): DatasetImportWorkerRuntimeConfiguration {
  required(environment, "DATABASE_URL");
  required(environment, "NORTH_DATA_IMPORT_S3_BUCKET");
  required(environment, "NORTH_DATA_IMPORT_S3_REGION");
  optionalBoolean(environment, "NORTH_DATA_IMPORT_S3_FORCE_PATH_STYLE");
  validateEndpoint(environment);
  validateScannerEndpoint(environment);

  const leaseMilliseconds = integer(environment, "NORTH_DATA_IMPORT_WORKER_LEASE_MS", 60_000, 5_000, 15 * 60_000);
  const heartbeatMilliseconds = integer(environment, "NORTH_DATA_IMPORT_WORKER_HEARTBEAT_MS", 15_000, 1_000, 5 * 60_000);
  if (heartbeatMilliseconds >= leaseMilliseconds)
    configurationError("NORTH_DATA_IMPORT_WORKER_HEARTBEAT_MS", "must be less than the lease duration");

  const loops = environment.NORTH_DATA_IMPORT_WORKER_LOOPS?.trim() || "lanes";
  if (loops !== "lanes" && loops !== "serial") configurationError("NORTH_DATA_IMPORT_WORKER_LOOPS", "must be lanes or serial");
  const concurrency = {
    security: integer(environment, "NORTH_DATA_IMPORT_SECURITY_CONCURRENCY", 1, 0, 4),
    analysis: integer(environment, "NORTH_DATA_IMPORT_ANALYSIS_CONCURRENCY", 1, 0, 4),
    materialization: integer(environment, "NORTH_DATA_IMPORT_MATERIALIZATION_CONCURRENCY", 1, 0, 4),
  };
  if (loops === "lanes" && !concurrency.security && !concurrency.analysis && !concurrency.materialization)
    configurationError("NORTH_DATA_IMPORT_*_CONCURRENCY", "must enable at least one stage");
  const maxActiveJobs = integer(environment, "NORTH_DATA_IMPORT_WORKER_MAX_ACTIVE_JOBS", 2, 1, 12);

  return {
    loops,
    concurrency,
    maxActiveJobs,
    workerId: environment.NORTH_DATA_IMPORT_WORKER_ID?.trim() || `${hostname()}:${process.pid}`,
    pollMilliseconds: integer(environment, "NORTH_DATA_IMPORT_WORKER_POLL_MS", 1_000, 100, 60_000),
    worker: {
      leaseMilliseconds,
      heartbeatMilliseconds,
      retryDelayMilliseconds: integer(
        environment,
        "NORTH_DATA_IMPORT_WORKER_RETRY_DELAY_MS",
        60_000,
        1_000,
        24 * 60 * 60_000,
      ),
      maximumBytes: integer(
        environment,
        "NORTH_DATA_IMPORT_MAX_BYTES",
        IMPORT_MAX_BYTES_DEFAULT,
        1,
        IMPORT_MAX_BYTES_CEILING,
      ),
    },
  };
}

export async function createDatasetImportWorkerRuntime(
  configuration: DatasetImportWorkerRuntimeConfiguration,
  dependencies: DatasetImportWorkerRuntimeDependencies = {},
) {
  const storage = dependencies.storage ?? datasetImportStorageFromEnvironment();
  await storage.assertImmutableVersioning();
  const scanner = dependencies.scanner
    ?? datasetImportMalwareScannerFromEnvironment({ maximumBytes: configuration.worker.maximumBytes });
  const archiveValidator = dependencies.archiveValidator ?? new SecureXlsxArchiveValidator();
  const analyzer = dependencies.analyzer ?? new StreamingDatasetImportAnalyzer(storage);
  const materializer = dependencies.materializer ?? new StreamingDatasetImportMaterializer(storage);
  const lease = { leaseMilliseconds: configuration.worker.leaseMilliseconds, heartbeatMilliseconds: configuration.worker.heartbeatMilliseconds, retryDelayMilliseconds: configuration.worker.retryDelayMilliseconds };
  const build: Record<DatasetImportLane, (workerId: string) => DatasetImportWorkerRunner> = {
    security: (workerId) => new NorthDatasetImportWorker(workerId, { storage, scanner, archiveValidator, configuration: configuration.worker }),
    analysis: (workerId) => new NorthDatasetImportAnalysisWorker(workerId, analyzer, lease),
    materialization: (workerId) => {
      const worker = new NorthDatasetImportMaterializationWorker(workerId, materializer, lease);
      // Idle time removes the artifacts of finished imports (T-007); throttled inside, so slots do not repeat it.
      return { async runOnce() { const result = await worker.runOnce(); if (result === "IDLE") await sweepImportArtifacts(storage); return result; } };
    },
  };
  const security = build.security(configuration.workerId);
  const analysis = build.analysis(configuration.workerId);
  const materialization = build.materialization(configuration.workerId);
  const concurrency = configuration.concurrency ?? { security: 1, analysis: 1, materialization: 1 };
  const lanes = (Object.keys(build) as DatasetImportLane[]).flatMap((lane) =>
    Array.from({ length: concurrency[lane] }, (_, slot) => ({ lane, slot, runner: build[lane](`${configuration.workerId}/${lane}-${slot + 1}`) })));
  return {
    lanes,
    async runOnce() {
      const result = await security.runOnce();
      if (result !== "IDLE") return result;
      const analysisResult = await analysis.runOnce();
      return analysisResult === "IDLE" ? materialization.runOnce() : analysisResult;
    },
  } satisfies DatasetImportWorkerRuntime;
}

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Polls one runner. After a job it polls again at once (more work is likely queued); it waits `pollMilliseconds` only
 * when idle or after an error, so an error never turns into a tight retry loop.
 */
export async function runDatasetImportWorkerLoop(
  runner: DatasetImportWorkerRunner,
  configuration: Pick<DatasetImportWorkerRuntimeConfiguration, "pollMilliseconds">,
  signal: AbortSignal,
  hooks: DatasetImportWorkerLoopHooks = {},
) {
  while (!signal.aborted) {
    let idle = true;
    try {
      const result = await runner.runOnce();
      idle = result === "IDLE";
      hooks.onResult?.(result);
    } catch {
      hooks.onError?.();
    }
    if (idle && !signal.aborted) await wait(configuration.pollMilliseconds, signal);
  }
}

/** FIFO counting semaphore: the global job budget shared by every lane slot of this process. */
export function jobBudget(size: number) {
  let free = size;
  const waiting: Array<() => void> = [];
  return {
    async acquire(signal: AbortSignal) {
      if (free > 0) { free -= 1; return true; }
      if (signal.aborted) return false;
      await new Promise<void>((resolve) => {
        const wake = () => { signal.removeEventListener("abort", abort); resolve(); };
        const abort = () => { waiting.splice(waiting.indexOf(wake), 1); resolve(); };
        waiting.push(wake);
        signal.addEventListener("abort", abort, { once: true });
      });
      return !signal.aborted;
    },
    release() {
      const next = waiting.shift();
      if (next) next(); else free += 1;
    },
    get free() { return free; },
  };
}

/**
 * T-032: one independent loop per stage slot, so a long materialization no longer holds up security checks and analysis
 * of other uploads. Each slot works one job at a time (backpressure: nothing is claimed without a free slot), every claim
 * stays lease-fenced in PostgreSQL, and a failing slot only affects itself. Slot loops start staggered so they do not
 * poll in lockstep. A global budget (`maxActiveJobs`) caps how many slots hold a job at once: a slot takes a token before
 * it tries to claim and gives it back right after an idle poll or a finished job, so the cap holds across all stages.
 */
export async function runDatasetImportWorkerLanes(
  runtime: DatasetImportWorkerRuntime,
  configuration: Pick<DatasetImportWorkerRuntimeConfiguration, "pollMilliseconds" | "loops" | "maxActiveJobs">,
  signal: AbortSignal,
  hooks: { onResult?: (result: string, lane: string) => void; onError?: (lane: string) => void } = {},
) {
  const budget = jobBudget(configuration.maxActiveJobs ?? runtime.lanes.length);
  if (configuration.loops === "serial")
    return runDatasetImportWorkerLoop(runtime, configuration, signal, { onResult: (result) => hooks.onResult?.(result, "serial"), onError: () => hooks.onError?.("serial") });
  await Promise.all(runtime.lanes.map(async ({ lane, slot, runner }, index) => {
    await wait(Math.floor((configuration.pollMilliseconds * index) / Math.max(1, runtime.lanes.length)), signal);
    const name = `${lane}-${slot + 1}`;
    const budgeted: DatasetImportWorkerRunner = {
      async runOnce() {
        if (!(await budget.acquire(signal))) return "IDLE";
        try { return await runner.runOnce(); } finally { budget.release(); }
      },
    };
    await runDatasetImportWorkerLoop(budgeted, configuration, signal, { onResult: (result) => hooks.onResult?.(result, name), onError: () => hooks.onError?.(name) });
  }));
}
