// Sending a run's bug reports before its final write (run_finished), so the finding can carry
// the held-back line and any new bug decision. Reporting is optional and the final write is
// not: reporting takes no 429 wait and has a fixed budget, because a hosted invocation can end
// well before the run's lock does. Job runs and carry-out cycles both use this.
import type { QuiverClient } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { heldBack, type BugReporter } from "./reporter.ts";

/** The most time bug reporting may take before a run's final write. */
export const BUG_FLUSH_BUDGET_MS = 15_000;
/** Time kept for the run's final write: with less than this left, the pre-finish flush is skipped. */
export const FLUSH_MIN_TIME_LEFT_MS = 30_000;

/** What reporting the run's bugs gave its finding. */
export interface FlushedBugs {
  /** Reports the privacy check held back, in full or their message. */
  held: number;
  /** New "Report this bug" decisions the run raised. */
  asked: string[];
}

const NOTHING: FlushedBugs = { held: 0, asked: [] };

/**
 * Flushes the reporter within the budget (and never into the last 30 s before the run's
 * deadline), with Quiver's 429 waits off. At the budget it aborts the flush, which stops before
 * its next draft, and returns nothing so the run goes on. `waitGuard` is put back as soon as the
 * budget is spent or the flush ends, whichever comes first, so the final write can wait out a 429.
 */
export async function flushBeforeFinish(opts: {
  bugs: BugReporter;
  quiver: QuiverClient;
  waitGuard: (ms: number) => boolean;
  log: RunLog;
  budgetMs?: number;
  /** Time left before the run's deadline; omitted means no deadline. */
  timeLeftMs?: number;
}): Promise<FlushedBugs> {
  const room = opts.timeLeftMs === undefined ? Number.POSITIVE_INFINITY : opts.timeLeftMs - FLUSH_MIN_TIME_LEFT_MS;
  if (room <= 0) {
    opts.log.event("bug.flush_skipped", { time_left_ms: opts.timeLeftMs ?? null }, "warn");
    return NOTHING;
  }
  const budgetMs = Math.min(opts.budgetMs ?? BUG_FLUSH_BUDGET_MS, room);
  const controller = new AbortController();
  opts.quiver.setWaitGuard(() => false);
  const flushing = opts.bugs.flush({ signal: controller.signal }).finally(() => opts.quiver.setWaitGuard(opts.waitGuard));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
    timer.unref?.();
  });
  try {
    const outcomes = await Promise.race([flushing, budget]);
    if (outcomes === null) {
      controller.abort();
      // The run's final write may wait out a 429 again, though the flush may still be going.
      opts.quiver.setWaitGuard(opts.waitGuard);
      opts.log.event("bug.flush_slow", { budget_ms: budgetMs }, "warn");
      return NOTHING;
    }
    return { held: outcomes.filter(heldBack).length, asked: outcomes.flatMap((o) => (o.outcome === "asked" && o.decisionId ? [o.decisionId] : [])) };
  } finally {
    clearTimeout(timer);
  }
}
