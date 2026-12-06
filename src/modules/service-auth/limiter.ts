/**
 * Fixed-window counters for the service channel. Better Auth's own limiter does not see `auth.api.*` calls, so the channel needs its
 * own. ponytail: per process (one CoreCrow instance today); move to PostgreSQL when more than one instance serves /v1/service/*.
 */
const windows = new Map<string, { start: number; count: number }>();
export function hit(key: string, max: number, windowMs: number, now = Date.now()): boolean {
  const current = windows.get(key);
  if (!current || now - current.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 50_000) for (const [k, w] of windows) if (now - w.start >= windowMs) windows.delete(k);
    return true;
  }
  current.count += 1;
  return current.count <= max;
}
export const resetLimiter = () => windows.clear();
