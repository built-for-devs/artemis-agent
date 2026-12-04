// Sending a run's bug reports before its final write (run_finished), so the finding can carry
// the held-back line and any new bug decision. Reporting is optional and the final write is
// not: reporting takes no 429 wait and has a fixed budget, because a hosted invocation can end
// well before the run's lock does. Job runs and carry-out cycles both use this.
import type { QuiverClient } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { heldBack, type BugReporter } from "./reporter.ts";

/** The most time bug reporting may take before a run's final write. */
export const BUG_FLUSH_BUDGET_MS = 15_000;

/** What reporting the run's bugs gave its finding. */
export interface FlushedBugs {
  /** Reports the privacy check held back, in full or their message. */
  held: number;
  /** New "Report this bug" decisions the run raised. */
  asked: string[];
}

/**
 * Flushes the reporter within the budget, with Quiver's 429 waits off, then puts `waitGuard`
 * back. Past the budget it returns nothing and the run goes on; the flush finishes on its own.
 */
export async function flushBeforeFinish(opts: {
  bugs: BugReporter;
  quiver: QuiverClient;
  waitGuard: (ms: number) => boolean;
  log: RunLog;
  budgetMs?: number;
}): Promise<FlushedBugs> {
  const budgetMs = opts.budgetMs ?? BUG_FLUSH_BUDGET_MS;
  opts.quiver.setWaitGuard(() => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
    timer.unref?.();
  });
  try {
    const outcomes = await Promise.race([opts.bugs.flush(), budget]);
    if (outcomes === null) {
      opts.log.event("bug.flush_slow", { budget_ms: budgetMs }, "warn");
      return { held: 0, asked: [] };
    }
    return { held: outcomes.filter(heldBack).length, asked: outcomes.flatMap((o) => (o.outcome === "asked" && o.decisionId ? [o.decisionId] : [])) };
  } finally {
    clearTimeout(timer);
    opts.quiver.setWaitGuard(opts.waitGuard);
  }
}
