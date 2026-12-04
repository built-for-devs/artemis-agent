// How long one carry-out item can take at worst, so a cycle never starts an item it cannot
// finish before its lock runs out. Quiver has no lock heartbeat, so the deadline is fixed
// when the cycle starts. Waits (rate-limit backoff, completion retries) are not counted:
// each one is taken only when it still fits before the deadline.
import type { CarryPlan } from "./route.ts";

export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

/** complete_decision is tried three times (now, after 1 minute, after 5). */
export const COMPLETE_ATTEMPTS = 3;

/** Outbound calls one attempt makes, besides the get_decision, last_seen and mark_seen calls. */
export function connectorCalls(plan: Extract<CarryPlan, { kind: "outbound" }>): number {
  // GitHub: default branch, existing PR, branch ref, base ref, create ref, a read and a write per file, open PR.
  return plan.action.connector === "github" ? 6 + 2 * plan.action.files.length : 1;
}

/** Time for the completion calls alone (no waits). */
export function completionMs(callTimeoutMs: number): number {
  return COMPLETE_ATTEMPTS * callTimeoutMs;
}

/** One attempt of the item's own work, without its completion. */
export interface Estimates {
  callTimeoutMs: number;
  rerunMs: (skill: string) => number;
  /** A job's timeout, for a retried job (defaults to rerunMs's default). */
  jobMs?: (job: string) => number;
}

export function attemptMs(plan: CarryPlan, opts: Estimates): number {
  switch (plan.kind) {
    case "outbound":
      return (3 + connectorCalls(plan)) * opts.callTimeoutMs;
    case "rerun":
      return opts.rerunMs(plan.skill);
    case "resume_job":
      return opts.callTimeoutMs;
    case "retry_job":
      // list_runs, last_seen, a list_runs to check an earlier start, two mark_seen and a dispatch
      // or comment. Each inline run is checked against the time left before it starts, so a long
      // job never blocks the decisions after it.
      return 6 * opts.callTimeoutMs;
    case "pause_job":
      return 2 * opts.callTimeoutMs;
    case "report_bug":
      // get_context, the tool list and report_bug itself.
      return 3 * opts.callTimeoutMs;
    case "complete_no":
    case "invalid":
      return opts.callTimeoutMs;
  }
}

export function worstCaseMs(plan: CarryPlan, opts: Estimates): number {
  return attemptMs(plan, opts) + completionMs(opts.callTimeoutMs);
}
