#!/usr/bin/env bash
# Data Engine V2 · worker resource comparison on the production VPS. Read-only unless --rollback-on-breach is given.
#   sudo scripts/worker-resource-sample.sh <out.csv> [--rollback-on-breach "--cpus=1.5 --memory=2g --memory-swap=2g --cpu-shares=1024"]
# Every 5 s, for the worker, API and database containers: cumulative CPU usage and throttling (cgroup v2 cpu.stat; per-interval
# values are the difference between rows), memory current/peak, cpu.weight and cpu.max; host CPU/IO/memory pressure; sda
# reads/writes/IO ms; PostgreSQL WAL position and active backends (read-only query); API health latency.
# Breach = production API health > HEALTH_LIMIT_MS (2000) or host CPU pressure some avg10 > PSI_LIMIT (40 %) for 3 samples in
# a row. On breach it always prints BREACH; with --rollback-on-breach it also applies the given limits to the worker with
# `docker update` (no restart, no redeploy) and exits 2. Import progress is never touched.
set -euo pipefail
out="${1:?output csv path}"
rollback=""
if [[ "${2:-}" == "--rollback-on-breach" ]]; then rollback="${3:?limits to apply on breach}"; fi
containers=(corecrow-dataset-worker corecrow-v1 corecrow-db)
psi_limit="${PSI_LIMIT:-40}"
health_limit_ms="${HEALTH_LIMIT_MS:-2000}"
strikes=0

cg() { local id; id="$(docker inspect -f '{{.Id}}' "$1" 2>/dev/null)" || return 1; echo "/sys/fs/cgroup/system.slice/docker-${id}.scope"; }
stat_of() { awk -v k="$2" '$1==k {print $2}' "$1/cpu.stat"; }
psi() { awk -F'[ =]' '/^some/ {print $3}' "/proc/pressure/$1"; }

echo "time,container,cpu_weight,cpu_max,usage_usec,nr_periods,nr_throttled,throttled_usec,memory_current,memory_peak,psi_cpu10,psi_io10,psi_mem10,sda_reads,sda_writes,sda_io_ms,wal_lsn,pg_active,api_health_ms" > "$out"
while true; do
  now="$(date -Is)"
  read -r reads writes io_ms < <(awk '$3=="sda" {print $4, $8, $13}' /proc/diskstats)
  read -r wal active < <(docker exec corecrow-db psql -U blackpolar -d blackpolar -AtF ' ' -c "SET default_transaction_read_only = on; SELECT pg_current_wal_lsn(), (SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND backend_type = 'client backend')" 2>/dev/null | tail -1 || echo "- -")
  health_ms="$(curl -s -o /dev/null -w '%{time_total}' --max-time 5 http://127.0.0.1:4100/v1/health | awk '{printf "%d", $1*1000}')"
  pc="$(psi cpu)"; pio="$(psi io)"; pmem="$(psi memory)"
  for name in "${containers[@]}"; do
    p="$(cg "$name")" || continue
    echo "$now,$name,$(cat "$p/cpu.weight"),\"$(cat "$p/cpu.max")\",$(stat_of "$p" usage_usec),$(stat_of "$p" nr_periods),$(stat_of "$p" nr_throttled),$(stat_of "$p" throttled_usec),$(cat "$p/memory.current"),$(cat "$p/memory.peak" 2>/dev/null || echo),$pc,$pio,$pmem,$reads,$writes,$io_ms,$wal,$active,$health_ms" >> "$out"
  done
  if awk -v p="$pc" -v l="$psi_limit" 'BEGIN {exit !(p > l)}' || [ "${health_ms:-0}" -gt "$health_limit_ms" ]; then strikes=$((strikes + 1)); else strikes=0; fi
  if [ "$strikes" -ge 3 ]; then
    echo "$now BREACH: psi_cpu=$pc api_health_ms=$health_ms" >&2
    if [[ -n "$rollback" ]]; then
      # shellcheck disable=SC2086
      docker update $rollback corecrow-dataset-worker >/dev/null && echo "$now worker limits set to: $rollback" >&2
      exit 2
    fi
    strikes=0
  fi
  sleep 5
done
