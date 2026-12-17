// Data Engine V2 · D-C1 · retention DRY RUN (read only; nothing is deleted, archived or changed).
//   pnpm exec tsx scripts/retention-dry-run.ts [--dataset <id> ...] [--json]
// Policy: NORTH_RETENTION_POLICY='{"default":{"keepPrevious":1},"organizations":{"<orgId>":{"keepPrevious":2,"datasets":{"<id>":{"keepPrevious":3}}}}}'
// The whole run is one READ ONLY transaction, so it cannot write even if a bug tried to.
import { prisma } from "../src/lib/database.js";
import { planDatasetRetention, retentionPolicyFrom } from "../src/modules/north/data/retention-plan.js";

const args = process.argv.slice(2);
const datasetIds = args.flatMap((arg, index) => (arg === "--dataset" && args[index + 1] ? [args[index + 1]!] : []));
const policy = retentionPolicyFrom(process.env.NORTH_RETENTION_POLICY);
const mib = (bytes: number) => `${(bytes / 1048576).toFixed(0)} MiB`;

try {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return planDatasetRetention(tx, policy, { datasetIds });
  }, { timeout: 120_000 });
  if (args.includes("--json")) console.log(JSON.stringify({ dryRun: true, policy, ...result }, null, 2));
  else {
    console.log(`DRY RUN: nothing was deleted. Policy default keeps the active revision + ${policy.default.keepPrevious} previous.`);
    console.log(`Estimated ${result.bytesPerRow.toFixed(0)} bytes per row (table + indexes).\n`);
    for (const plan of result.plans) {
      console.log(`dataset ${plan.datasetId} (org ${plan.organizationId}): active v${plan.activeVersion ?? "-"}, ${plan.revisions} revisions, keeps v${plan.keptVersions.join(", v")} (keepPrevious ${plan.rule.keepPrevious})`);
      console.log(`  candidates: ${plan.candidates.length} batches, ${plan.candidateRows} rows, ~${mib(plan.estimatedBytes)}`);
      for (const candidate of plan.candidates) console.log(`    batch ${candidate.batchId} ${candidate.createdAt.toISOString().slice(0, 10)}: ${candidate.rows} rows ~${mib(candidate.estimatedBytes)}; versions lost: ${candidate.revisionsLost.map((v) => `v${v}`).join(", ") || "none"}${candidate.shared ? " (shared)" : ""}`);
      if (plan.revisionsRemoved.length) console.log(`  versions no longer restorable: v${plan.revisionsRemoved.join(", v")}`);
      if (plan.revisionsPartiallyKept.length) console.log(`  versions dropped but sharing kept APPEND batches: v${plan.revisionsPartiallyKept.join(", v")}`);
      for (const note of plan.notes) console.log(`  note: ${note}`);
    }
    const total = result.plans.reduce((sum, plan) => sum + plan.estimatedBytes, 0);
    const rows = result.plans.reduce((sum, plan) => sum + plan.candidateRows, 0);
    console.log(`\nTOTAL candidates: ${rows} rows, ~${mib(total)} (before VACUUM; actual reclaim depends on bloat and index layout).`);
  }
} finally {
  await prisma.$disconnect();
}
