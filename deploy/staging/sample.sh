#!/usr/bin/env bash
# Data Engine V2 · staging benchmark sampler and production guardrail. Read-only towards production.
# Usage (on the VPS, while a staging benchmark runs): sudo deploy/staging/sample.sh /var/lib/blackpolar-staging/bench-$(date +%s).csv
# Every 5 s: per-container CPU usage and throttling, memory, host CPU/IO pressure, disk latency/IOPS, staging WAL position and
# production API health latency. Stops the staging worker and API after 3 consecutive samples with host CPU pressure > 40 %
# or a production health check slower than 2 s.
set -euo pipefail
out="${1:?output csv path}"
containers=(corecrow-staging-db corecrow-staging-worker corecrow-staging-api corecrow-staging-minio corecrow-staging-clamav corecrow-v1 corecrow-db corecrow-dataset-worker)
psi_limit="${PSI_LIMIT:-40}"
health_limit_ms="${HEALTH_LIMIT_MS:-2000}"
strikes=0

cgroup_of() { local id; id="$(docker inspect -f '{{.Id}}' "$1" 2>/dev/null)" || return 1; echo "/sys/fs/cgroup/system.slice/docker-${id}.scope"; }
stat_of() { awk -v k="$2" '$1==k {print $2}' "$1/cpu.stat" 2>/dev/null || echo ""; }

echo "time,container,usage_usec,nr_throttled,throttled_usec,memory_bytes,psi_cpu_some10,psi_io_some10,disk_reads,disk_writes,disk_ms_io,staging_wal_lsn,prod_health_ms" > "$out"
while true; do
  now="$(date -Is)"
  psi_cpu="$(awk -F'[ =]' '/^some/ {print $3}' /proc/pressure/cpu)"
  psi_io="$(awk -F'[ =]' '/^some/ {print $3}' /proc/pressure/io)"
  read -r reads writes ms_io < <(awk '$3=="sda" {print $4, $8, $13}' /proc/diskstats)
  wal="$(docker exec corecrow-staging-db psql -U "${STAGING_DB_USER:-corecrow_staging}" -d corecrow_staging -Atc 'SELECT pg_current_wal_lsn()' 2>/dev/null || echo "")"
  health_ms="$(curl -s -o /dev/null -w '%{time_total}' --max-time 5 http://127.0.0.1:4100/v1/health | awk '{printf "%d", $1*1000}')"
  for name in "${containers[@]}"; do
    cg="$(cgroup_of "$name")" || continue
    echo "$now,$name,$(stat_of "$cg" usage_usec),$(stat_of "$cg" nr_throttled),$(stat_of "$cg" throttled_usec),$(cat "$cg/memory.current" 2>/dev/null),$psi_cpu,$psi_io,$reads,$writes,$ms_io,$wal,$health_ms" >> "$out"
  done
  if awk -v p="$psi_cpu" -v l="$psi_limit" 'BEGIN {exit !(p > l)}' || [ "${health_ms:-0}" -gt "$health_limit_ms" ]; then strikes=$((strikes + 1)); else strikes=0; fi
  if [ "$strikes" -ge 3 ]; then
    echo "$now guardrail: production under pressure (psi_cpu=$psi_cpu health_ms=$health_ms); stopping staging worker and api" >&2
    docker stop corecrow-staging-worker corecrow-staging-api >/dev/null 2>&1 || true
    exit 2
  fi
  sleep 5
done
