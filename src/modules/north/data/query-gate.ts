import { fail } from "../../../shared/errors.js";

/** A dashboard fires a dozen heavy aggregates at once; running them all together makes every one miss the timeout. Excess waits here, outside any transaction. */
export const MAX_CONCURRENT = 4;
/** Waiting longer than this only ends in a proxy timeout with the query still to run: refuse early with a retryable error instead. */
export const MAX_WAIT_MS = 20_000;

let running = 0;
const waiting: Array<() => void> = [];

export type GateOptions = {
  /** Bounds the queue for callers that are not authenticated (RM-012): beyond it the request is refused instead of piling up. */
  maxWaiting?: number;
  /** Aborted when the caller goes away: work it is no longer waiting for is never started. */
  signal?: AbortSignal;
  maxWaitMs?: number;
  /** Fixed endpoint name for the outcome log (bounded set, never an id or user input). */
  label?: string;
};

/**
 * Data Engine V2 T-033: one `north.query.gate` log line per gated request, so a cancelled request can be told apart:
 * `abandoned_queued` (the caller left while waiting for a slot: the query never ran), `caller_left` (the query ran to
 * the end for nobody: wasted PostgreSQL work), `ok`, `busy` (refused after waiting) or `error`. `waitMs` is time
 * queued for a slot, `runMs` time holding one. No ids, filters or values are logged.
 */
export const queryGateStats = { ok: 0, abandonedQueued: 0, callerLeft: 0, busy: 0, error: 0 };
function report(label: string | undefined, outcome: "ok" | "abandoned_queued" | "caller_left" | "busy" | "error", waitMs: number, runMs: number) {
  queryGateStats[outcome === "abandoned_queued" ? "abandonedQueued" : outcome === "caller_left" ? "callerLeft" : outcome] += 1;
  if (process.env.NORTH_QUERY_GATE_LOG === "false") return;
  console.info(JSON.stringify({ event: "north.query.gate", label: label ?? "other", outcome, waitMs: Math.round(waitMs), runMs: Math.round(runMs), running, waiting: waiting.length }));
}

const abandoned = () => fail(499, "REQUEST_ABORTED", "The request was cancelled before the query started");

/**
 * Runs `work` in one of the MAX_CONCURRENT slots. A freed slot is handed straight to the oldest waiter, so a newcomer can
 * never take it in between. Work that already started is not interrupted: identical queries share one execution.
 */
export async function gated<T>(work: () => Promise<T>, { maxWaiting = Infinity, signal, maxWaitMs = MAX_WAIT_MS, label }: GateOptions = {}): Promise<T> {
  const queuedAt = performance.now();
  if (signal?.aborted) { report(label, "abandoned_queued", 0, 0); abandoned(); }
  if (running < MAX_CONCURRENT) running += 1;
  else {
    if (waiting.length >= maxWaiting) { report(label, "busy", 0, 0); fail(503, "SERVICE_BUSY", "Too many concurrent queries, retry shortly"); }
    await new Promise<void>((resolve, reject) => {
      const leave = (settle: () => void) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); settle(); };
      const start = () => leave(resolve);
      const giveUp = (refuse: () => never) => {
        waiting.splice(waiting.indexOf(start), 1);
        leave(() => { try { refuse(); } catch (error) { reject(error); } });
      };
      const onAbort = () => { report(label, "abandoned_queued", performance.now() - queuedAt, 0); giveUp(abandoned); };
      const timer = setTimeout(() => { report(label, "busy", performance.now() - queuedAt, 0); giveUp(() => fail(503, "SERVICE_BUSY", "Too many concurrent queries, retry shortly")); }, maxWaitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(start);
    });
  }
  const startedAt = performance.now();
  let outcome: "ok" | "caller_left" | "error" = "error";
  try {
    const value = await work();
    outcome = signal?.aborted ? "caller_left" : "ok";
    return value;
  } finally {
    report(label, outcome, startedAt - queuedAt, performance.now() - startedAt);
    const next = waiting.shift();
    if (next) next(); else running -= 1;
  }
}
