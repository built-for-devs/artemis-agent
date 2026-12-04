// complete_decision after the work succeeded: the work is never redone, only the completion
// is retried (now, after 1 minute, after 5), and only while the wait still fits before the
// cycle's deadline.
import { errorMessage, QuiverToolError } from "../errors.ts";
import type { QuiverClient } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { BACKOFF_MS, type Sleep } from "./backoff.ts";

export interface CompleteInput {
  id: string;
  resultUrl?: string;
  note?: string;
  /** Closes the decision as failed, with this as the reason (a decision carry-out will never run). */
  error?: string;
}

export interface CompleteDeps {
  quiver: QuiverClient;
  sleep: Sleep;
  log?: RunLog | undefined;
  /** False when waiting ms would cross the deadline. */
  canWait: (ms: number) => boolean;
}

/** Quiver refuses a second completion; the decision is already closed, which is the goal. */
function alreadyClosed(err: unknown): boolean {
  return err instanceof QuiverToolError && /already (done|failed)/i.test(err.message);
}

/** Runs a Quiver write now, after 1 minute and after 5 (waits only while they fit); true when it succeeded. */
export async function retryWrite(fn: () => Promise<void>, deps: Omit<CompleteDeps, "quiver">, onFail: (attempt: number, err: unknown) => void): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fn();
      return true;
    } catch (err) {
      onFail(attempt + 1, err);
      const delay = BACKOFF_MS[attempt];
      if (delay === undefined || !deps.canWait(delay)) return false;
      await deps.sleep(delay);
    }
  }
}

/** True when the decision is closed in Quiver; false when every attempt failed. */
export async function completeWithRetry(input: CompleteInput, deps: CompleteDeps): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await deps.quiver.completeDecision(input);
      return true;
    } catch (err) {
      if (alreadyClosed(err)) return true;
      const delay = BACKOFF_MS[attempt];
      deps.log?.event("carryout.complete_failed", { decision_id: input.id, attempt: attempt + 1, error: errorMessage(err) }, "warn");
      if (delay === undefined || !deps.canWait(delay)) return false;
      await deps.sleep(delay);
    }
  }
}
