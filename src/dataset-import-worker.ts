import { prisma } from "./lib/database.js";
import {
  createDatasetImportWorkerRuntime,
  datasetImportWorkerRuntimeConfiguration,
  runDatasetImportWorkerLanes,
} from "./modules/north/data/import-worker-runtime.js";
import { releaseAllVerifiedCopies } from "./modules/north/data/import-verified-copy.js";

const shutdown = new AbortController();
const stop = () => shutdown.abort();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);

try {
  const configuration = datasetImportWorkerRuntimeConfiguration();
  const worker = await createDatasetImportWorkerRuntime(configuration);
  console.info(`Dataset import worker started (${configuration.loops === "serial" ? "serial loop" : worker.lanes.map(({ lane, slot }) => `${lane}-${slot + 1}`).join(", ")}; at most ${configuration.maxActiveJobs} jobs at once)`);
  await runDatasetImportWorkerLanes(worker, configuration, shutdown.signal, {
    onResult: (result, lane) => {
      if (result !== "IDLE") console.info(`Dataset import worker cycle completed: ${lane} ${result}`);
    },
    onError: (lane) => console.error(`Dataset import worker cycle failed: ${lane}`),
  });
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown startup error";
  console.error(`Dataset import worker failed to start: ${message}`);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  await releaseAllVerifiedCopies();
  await prisma.$disconnect();
  console.info("Dataset import worker stopped");
}
