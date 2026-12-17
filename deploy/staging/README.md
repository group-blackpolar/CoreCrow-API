# CoreCrow staging (Data Engine V2 · D-A3)

This is an isolated environment for import and query benchmarks. It runs on the production VPS (8 vCPU, 23 GiB RAM,
about 150 GB free disk on 2026-12-17). **This folder prepares staging; it does not start it.** Bringing staging up, and
copying any real data into it, each need an explicit order.

## Isolation

| Resource | Production | Staging |
|---|---|---|
| Compose project and network | `corecrow-api_default` | `corecrow-staging`, with no route to production |
| PostgreSQL | `corecrow-db`, 127.0.0.1:5432 | `corecrow-staging-db`, 127.0.0.1:55432, its own role and database |
| Object storage | `corecrow-minio`, 127.0.0.1:9000 | `corecrow-staging-minio`, 127.0.0.1:59000, its own root user, bucket and app key |
| Malware scanner | `corecrow-clamav` (4 CPU / 4 GiB) | `corecrow-staging-clamav` (2 CPU / 3 GiB) |
| API | `corecrow-v1`, 127.0.0.1:4100 | `corecrow-staging-api`, 127.0.0.1:4200, not published by nginx |
| Import worker | `corecrow-dataset-worker` (1.5 CPU / 2 GiB) | `corecrow-staging-worker` (same limits by default) |
| Secrets | `/etc/blackpolar/corecrow.env` | `/etc/blackpolar/corecrow-staging.env`, all values new |
| Disk | `/var/lib/...` | `/var/lib/blackpolar-staging`, a size-limited mount |

### Protecting production

Production always wins contention:

- every staging container has hard CPU and memory caps;
- every staging container has `cpu_shares: 256` (the default is 1024), so production gets the CPU first;
- PostgreSQL and MinIO have `blkio weight: 100` (the default is 500), so production gets the disk first.

## Steps, once authorized

1. **Disk quota.** Create a fixed-size filesystem image and mount it at `/var/lib/blackpolar-staging`, for example 60 GB:
   `fallocate -l 60G /var/lib/blackpolar-staging.img`, then `mkfs.ext4`, then add an `/etc/fstab` loop mount.
   Staging can then never fill the production disk. Create the `postgres`, `minio` and `clamav` directories inside it.
2. **Secrets.** Copy `corecrow-staging.env.example` to `/etc/blackpolar/corecrow-staging.env` (root-owned, mode 0600)
   and fill it with **new** secrets. Use the same image digests as production for MinIO and ClamAV.
3. **Start the services.** `docker compose -f staging.compose.yml --env-file /etc/blackpolar/corecrow-staging.env up -d db minio clamav`
4. **Bucket and app key.** Create the bucket with versioning on, and a bucket-scoped app key. Reuse the same steps as
   `scripts/provision-dataset-services.sh`, pointed at the staging MinIO.
5. **Migrate.** Run the migrations, then start `api` and `worker` with the candidate image.
6. **Load data.**
   - Synthetic data: `scripts/build-sample-import-xlsx.mjs`.
   - Real samples: only those authorized for staging (for example, the October CTR and Master House workbooks).
     Delete them when the benchmark ends.
7. **Stop.** Use `docker compose ... down` when not benchmarking. Staging is not meant to run permanently.

## Benchmark guardrail

`deploy/staging/sample.sh` samples every 5 s while a benchmark runs and writes a CSV:

| Measure | What it tracks |
|---|---|
| CPU | per-container usage and throttling (`cpu.stat` `nr_throttled` / `throttled_usec`) |
| Memory | per-container usage |
| Host pressure | PSI for CPU and IO |
| Disk | latency and IOPS (`/proc/diskstats`) |
| PostgreSQL WAL | `pg_current_wal_lsn` |

It **stops the staging worker and API** as soon as either of these holds for 3 samples in a row:

- host CPU pressure (`some avg10`) is above 40 %;
- production's API health check (127.0.0.1:4100/v1/health) takes more than 2 s.

Run heavy benchmarks at night (CET).

## Benchmark matrix (T-005 / T-006 / T-032)

| Axis | Values |
|---|---|
| Writer | Prisma `createMany` (today) · COPY JSONB · COPY typed columns |
| Worker CPU | 1 · 1.5 (production) · 2 · 3 (`STAGING_WORKER_CPUS`) |
| Worker memory | 1g · 2g (production) · 3g (`STAGING_WORKER_MEMORY`) |
| Concurrency | 1 import · 2 imports from different organizations (T-032 lanes) |
| Query load | none · 10 dashboard bindings in a loop during the import |
| Files | MH October (28 MB, 206 k rows) · CTR October (72 MB, 853 k rows) · 1 M-row synthetic file |

For every run, record:

- the per-stage `stageMetrics` (T-002);
- the gate outcomes (T-033);
- the WAL;
- the container samples above;
- query p50, p95 and p99 during the run.

Keep parse, write and publish times separate.

## Reproducibility limits

These must be stated with every result:

- **Shared host.** Production traffic, backups (the nightly `COPY TO`, up to 12 minutes) and ClamAV signature updates
  share the CPU and disk. Repeat each run 3 times and report the median and the spread.
- **Smaller database memory.** shared_buffers is 2 GB here, against 6 GB in production, so cache hit rates differ.
  Run the same query set warm and cold.
- **Weaker scanner.** ClamAV has less CPU than in production, so scan times are an upper bound.
- **Disk priority.** Production has disk priority (blkio weight), so staging disk latency is pessimistic under load.
- **Data volume.** Staging holds only the data loaded into it. Production's `NorthDatasetRow` holds 3.7 M rows
  (5.6 GB), so query plans on staging only match once similar volumes are loaded.
