# Dataset-import services on the replacement VPS

This document prepares the infrastructure required for ordinary XLSX ingestion.
It does not authorize a deployment or turn the worker on by itself. Until every
gate below has passed, `NORTH_DATA_IMPORT_WORKER_ENABLED` must stay `false` and
the application continues to reject ordinary imports safely.

## What is required

| Component | Why it is required | Deployment boundary |
| --- | --- | --- |
| Private MinIO/S3 bucket with versioning | Pins every scan and parser read to the exact object version confirmed by the API. | No host port; persistent `/data` mount. |
| Separate bucket-scoped access identity | Lets the API sign upload URLs and lets workers inspect/read/delete only import objects. | Stored only in the root-owned API runtime file. |
| ClamAV `clamd` service | Scans dataset imports, ordinary NORTH assets and user avatars before they become usable. | No host port; only the CoreCrow Docker network. |
| Dataset worker | Claims durable PostgreSQL jobs and runs the security, analysis and materialization phases. | Separate container from the API, same release image. |
| Infrastructure probe | Checks S3 versioning and sends harmless content through ClamAV's real `INSTREAM` protocol. | Runs before a candidate worker starts. |
| Capacity and backups | Keeps datasets, virus signatures and PostgreSQL recoverable without exhausting the host. | Host operator responsibility. |

The API container must not be given MinIO administrator credentials. The bucket
policy supplied in [`../deploy/minio-dataset-import-policy.json`](../deploy/minio-dataset-import-policy.json)
grants only `GetBucketVersioning`, object upload, versioned read and deletion.
It constrains normal application access to the `north-data-imports/` prefix and
allows version deletion only within the isolated probe prefix. It intentionally
does not grant bucket administration or broad listing.

## Host layout and capacity

The old 2-vCPU/approximately 4-GiB VPS is not a safe target for colocated
ClamAV. The approved replacement target is at least 8 vCPU, 24 GiB RAM and
300 GB SSD. Reserve capacity for PostgreSQL, CoreCrow, Docker images, release
rollback containers, MinIO objects, ClamAV signatures and PostgreSQL dumps.

Use persistent host paths outside release directories, for example:

```text
/var/lib/blackpolar/minio
/var/lib/blackpolar/clamav
/var/backups/blackpolar
```

Do not expose MinIO port 9000, its console port 9001, ClamAV port 3310 or
PostgreSQL to the public network. They must share the configured
`CORECROW_DOCKER_NETWORK` Docker network with CoreCrow only (the compatibility
default is `corecrow-api_default`). Put the MinIO data
directory and PostgreSQL backup directory on monitored storage and include both
in the VPS backup plan. A database dump alone cannot restore uploaded source
objects; an object-store backup alone cannot restore import state.

## One-time private-service setup

1. On the replacement VPS, copy
   [`../deploy/dataset-services.env.example`](../deploy/dataset-services.env.example)
   to `/etc/blackpolar/corecrow-dataset.env`, generate distinct high-entropy
   values for all four MinIO credentials (alphanumeric, unquoted: `docker run --env-file`
   keeps quotes literally), set persistent paths, and set reviewed immutable images.
   MinIO no longer publishes images, so build `MINIO_IMAGE` and `MC_IMAGE` from the
   pinned official source with `bash scripts/build-minio-images.sh` (it prints the
   `sha256:<id>` values; see [ADR-023](decisions/023-object-storage-sourcing-and-backups.md)).
   `CLAMAV_IMAGE` is the official `clamav/clamav` image pinned by digest.
2. Set ownership to `root:root` and permissions to `0600`. Never put this file
   in a repository, release directory, GitHub secret value, or client bundle.
3. From an immutable release directory, run:

   ```sh
   sudo bash scripts/provision-dataset-services.sh
   ```

   It creates the private containers, waits for health, creates the import
   bucket, enables bucket versioning, creates the application identity and
   attaches the narrow bucket policy. It does not read or print the API runtime
   secrets and does not enable the worker.

## Disposable end-to-end smoke

`scripts/smoke-xlsx-stack.sh` starts an isolated API and worker with their own throwaway PostgreSQL (the production database and accounts are
never touched) that use the real private MinIO and ClamAV, and drives `scripts/smoke-xlsx-driver.mjs` through upload, ClamAV, OOXML
validation, analysis, mapping, activation and aggregate queries checked against `scripts/build-sample-import-xlsx.mjs` (synthetic fixture and
expected totals). Negative cases: another tenant and anonymous callers, a formula workbook, text declared as XLSX, EICAR (plain and inside a
ZIP), a tampered replay of the signed upload, cancellation, a worker stopped with a queued import, and ClamAV stopped (must block, never
approve). It also checks that every confirmed import has a pinned storage version and that no secret appears in service logs.
After a run, remove the smoke objects from the dataset bucket (only when no real imports exist).

## Backups

`scripts/backup-vps.sh` runs daily from `deploy/systemd/corecrow-backup.timer` (install the script as
`/usr/local/sbin/corecrow-backup` and the two units under `/etc/systemd/system`). It writes a verified PostgreSQL custom-format
dump with a SHA-256 manifest and mirrors both buckets under `/var/backups/blackpolar/scheduled`. These are on-host copies:
configure an off-host destination (pull or push to a separate provider) before relying on them for disaster recovery. Restore
check: `pg_restore` the newest dump into a scratch database and compare counts.

If a service must be recreated, retain the MinIO data and ClamAV database paths.
Recreating the MinIO data path loses immutable source files and prevents import
recovery. A bucket versioning status other than `Enabled` is a hard failure;
do not bypass it with a latest-object read.

## API runtime configuration

Add these values manually to the root-owned `/etc/blackpolar/corecrow.env`.
Use the **application** identity from `corecrow-dataset.env`, never the MinIO
root identity. Values shown as placeholders are not commands and must not be
committed.

```dotenv
NORTH_DATA_IMPORT_S3_BUCKET="corecrow-dataset-imports"
NORTH_DATA_IMPORT_S3_REGION="us-east-1"
NORTH_DATA_IMPORT_S3_ENDPOINT="http://corecrow-minio:9000"
NORTH_DATA_IMPORT_S3_FORCE_PATH_STYLE=true
NORTH_ASSET_S3_BUCKET="corecrow-assets"
NORTH_ASSET_S3_REGION="us-east-1"
NORTH_ASSET_S3_ENDPOINT="http://corecrow-minio:9000"
NORTH_ASSET_S3_FORCE_PATH_STYLE=true
CORECROW_CLAMAV_HOST="corecrow-clamav"
CORECROW_CLAMAV_PORT=3310
CORECROW_CLAMAV_TIMEOUT_MS=700000
CORECROW_CLAMAV_DEADLINE_MS=900000
CORECROW_CLAMAV_MAX_BYTES=262144000
CORECROW_CLAMAV_CHUNK_BYTES=65536
AWS_ACCESS_KEY_ID="<dataset-import-access-key>"
AWS_SECRET_ACCESS_KEY="<dataset-import-secret>"
NORTH_DATA_IMPORT_WORKER_ENABLED=false
CORECROW_DOCKER_NETWORK="corecrow-api_default"
```

The provisioning policy grants only versioned dataset-import/probe prefixes in
the dataset bucket and `north-assets/*`, `user-avatars/*` and the harmless probe
prefix in the separate asset bucket. The S3 endpoint is a private Docker
hostname, not a public URL. Do not set `CORECROW_CLAMAV_SOCKET` together with
the host/port pair. Legacy `NORTH_DATA_IMPORT_CLAMAV_*` values remain accepted
temporarily, but new hosts use the shared `CORECROW_CLAMAV_*` endpoint.
`CORECROW_DOCKER_NETWORK` must exactly match the value in
`/etc/blackpolar/corecrow-dataset.env`; the provisioning script checks this
without printing either runtime file.

## Enabling and rollback

1. Deploy a verified application release. With the worker still disabled, this
   changes no import processing.
2. Run the read-only `audit-dataset-infrastructure` workflow operation and
   confirm the private service containers are healthy and configuration is
   present without revealing values.
3. On the host, run both candidate-image probes against the root-only runtime file:

   ```sh
   sudo docker run --rm --network "<configured-corecrow-network>" \
     --env-file /etc/blackpolar/corecrow.env corecrow-api:<release> \
     node scripts/verify-dataset-infrastructure.mjs

   sudo docker run --rm --network "<configured-corecrow-network>" \
     --env-file /etc/blackpolar/corecrow.env corecrow-api:<release> \
     node scripts/verify-asset-infrastructure.mjs
   ```

   The dataset probe requires a non-null VersionId and scans the exact private
   bytes. The asset probe writes to its separate probe prefix, checks the exact
   VersionId, pinned reads and a version-pinned signed URL, scans a clean object
   (approved) and the EICAR test string (quarantined) through the production
   `MalwareScanner`, then removes every probe version. A failure is a hard stop; leave the worker and uploads disabled and
   investigate the private service.
4. Only after the successful probe, change
   `NORTH_DATA_IMPORT_WORKER_ENABLED=true` in the root-only API runtime file and
   deploy the same verified release. `scripts/deploy-vps.sh` repeats the probe,
   starts a candidate worker, and swaps it only after the candidate remains
   running. The old API and worker containers remain available for rollback.
5. Perform one authorized, disposable XLSX import in a non-production tenant,
   validate upload → scan → analysis → mapping → activation, then verify a
   published binding with an appropriately scoped account. This is a separate
   acceptance action; do not use the trusted demo seed as proof of the ordinary
   import path.

To stop processing during an incident, set the worker flag to `false` and make
the next verified deployment. Do not delete MinIO objects, database rows or
ClamAV data as an incident response: the jobs and immutable source versions are
evidence needed for recovery and audit.

## Ongoing operations

- Monitor filesystem capacity for MinIO, PostgreSQL and `/var/backups/blackpolar`;
  alert before any reaches 80% used. Keep enough space for a full database dump
  and the largest retained upload set.
- Back up PostgreSQL and MinIO data on independent schedules; test restoration
  into an isolated environment. Retain backup records according to the approved
  retention policy before automating deletion.
- Update ClamAV signature data and rotate the MinIO application identity through
  a planned maintenance procedure. Re-run the infrastructure probe afterward.
- Review pinned container image digests and their supply-chain/security status
  before each intentional service upgrade. Upgrade one service at a time and
  keep the prior data mount intact.
- The current materialization slice remains bounded to one worksheet, 50,000
  rows and 64 MiB child output. Chunked ingestion, append manifests and
  retention/garbage collection are still separate product work.
- Dataset workers run with `no-new-privileges`, a 256 PID ceiling and the
  configurable CPU/memory limits described in "Worker resource limits" below
  (default 1.5 CPU, 2 GiB including swap). A read-only root filesystem is not
  enabled because the isolated parser needs bounded writable temporary storage;
  move that scratch space to an explicitly mounted, size-capped `tmpfs` only
  after a production-equivalent parser acceptance test proves compatibility.

## Worker resource limits

`scripts/deploy-vps.sh` reads four optional values from the root-only runtime file
(`/etc/blackpolar/corecrow.env`) and validates them inside the new image **before**
any container is replaced; an invalid value aborts the release and leaves the
running API and worker untouched. Quotes around a value are accepted.

| Variable | Default | Accepted |
|---|---|---|
| `NORTH_DATA_IMPORT_WORKER_CPUS` | `1.5` | 0.5 up to the host CPU count, two decimals |
| `NORTH_DATA_IMPORT_WORKER_MEMORY` | `2g` | `<n>m` or `<n>g`, from 1 GiB up to half of host memory |
| `NORTH_DATA_IMPORT_WORKER_MEMORY_SWAP` | same as memory (no swap) | ≥ memory |
| `NORTH_DATA_IMPORT_WORKER_CPU_SHARES` | unset | integer 2–262144 |

Self-hosted installations that set nothing keep exactly the previous limits. The
release log prints the applied values (`Candidate dataset worker limits: …`).

**What CPU shares do on this host.** The VPS runs cgroup v2 with the systemd
driver (Docker 29.8, runc 1.5.1). Docker converts `--cpu-shares` to `cpu.weight`;
measured on the VPS on 2026-12-17: 256 → 35, 512 → 59, 1024 → 100, 2048 → 174.
Containers without shares (API, database, MinIO, ClamAV) have weight 100. The
weight only matters while CPUs are contended: it divides CPU time between busy
siblings of `system.slice` (with `--cpu-shares 512` the worker gets ~59/159 of a
core it fights the database for). It reserves nothing, is not an absolute
priority, and `--cpus` remains the hard ceiling. The host has no swap, so
`--memory-swap` equal to `--memory` is the effective setting either way.

**What can change the limits.** Only `deploy-vps.sh` creates worker containers.
Restarts (`--restart unless-stopped`) and `docker update` keep a container's
limits. A failed release restores the previous worker container, which keeps
the limits it had. Nothing else (systemd units, timers, compose files) touches
the worker.

**Change limits now, without a release** (takes effect immediately, no restart):

```bash
sudo docker update --cpus 4 --memory 4g --memory-swap 4g --cpu-shares 512 corecrow-dataset-worker
```

Roll back the same way (`--cpu-shares 1024` gives weight 100, the same as
leaving it unset; lowering memory fails if the worker currently uses more, in
that case wait for the running job):

```bash
sudo docker update --cpus 1.5 --memory 2g --memory-swap 2g --cpu-shares 1024 corecrow-dataset-worker
```

A live change is lost at the next release unless the runtime file carries the
same values. To make it persistent, edit the four variables in
`/etc/blackpolar/corecrow.env`; to restore the defaults, delete them. Verify with
`docker inspect -f '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.CpuShares}}' corecrow-dataset-worker`
and `cat /sys/fs/cgroup/system.slice/docker-<id>.scope/cpu.weight`.

`scripts/worker-resource-sample.sh <out.csv>` samples, every ~5 s and read-only,
CPU usage/throttling, memory current/peak and weight of the worker, API and
database, host pressure, disk counters, WAL position, active backends and API
health latency. With `--rollback-on-breach "<docker update flags>"` it applies
those flags to the worker after three consecutive samples with API health over
2 s or host CPU pressure over 40 %.

Once T-032 (PR #82) is merged, the worker process also has a global job budget across its lanes,
`NORTH_DATA_IMPORT_WORKER_MAX_ACTIVE_JOBS` (default 2).

## Row writer (Data Engine V2 T-006)

`NORTH_IMPORT_WRITER` chooses how the worker stores rows. Keep it unset (`legacy`) in production until the T-005
benchmark is approved.

| Value | Behaviour |
|---|---|
| `legacy` (default, and any other value) | `createMany` inside the one transaction that also publishes the revision |
| `copy` | `COPY` in blocks of 10,000 rows into a `STAGING` batch, then a short transaction publishes it |

With `copy`, every block commits its rows and the checkpoint (`rowCount`) together, and only if PostgreSQL confirms in
that same transaction that the worker still holds the claim. A retry continues after the last committed block. If the
parser or the mapped fields changed in between, the staged rows are discarded and written again. A `STAGING` batch is
invisible: queries start from revision links, and a trigger refuses to link a batch that is not `PUBLISHED`.

Rows of a failed or cancelled import are deleted by idle workers, one block per poll. Triggers still reject any change to
a published batch or its rows, so this cannot reach published data.

Rollback: set `NORTH_IMPORT_WRITER=legacy` (or delete it) and restart the worker. An import that already has staged rows
is still finished with `copy`. To go back to an older image, first wait until this returns 0:
`SELECT count(*) FROM "NorthDatasetImportBatch" WHERE "state" <> 'PUBLISHED';`

## Large workbooks and ClamAV (2026-10-19)

A ~98 MB workbook failed with `IMPORT_MALWARE_SCANNER_UNAVAILABLE`. clamd scans inside the ZIP (~1 GB of XML): it hit its 120 s default `MaxScanTime` (`Heuristics.Limits.Exceeded.MaxScanTime`) while the client had already given up after `CORECROW_CLAMAV_TIMEOUT_MS=30000` waiting for the verdict. The compose file now sets `MaxFileSize 1100M`, `MaxScanSize 3000M`, `MaxScanTime 600000` and the API/worker use `CORECROW_CLAMAV_TIMEOUT_MS=700000` / `CORECROW_CLAMAV_DEADLINE_MS=900000`. After changing the compose file, recreate only the scanner: `docker compose --project-name corecrow-dataset --env-file /etc/blackpolar/corecrow-dataset.env -f <release>/deploy/dataset-services.compose.yml up -d --no-deps clamav`.
