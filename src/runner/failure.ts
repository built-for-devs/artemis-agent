// The decision a failed run raises: a pick_one (Retry now / Pause this job / Dismiss) with a
// plain one-sentence summary and the error, cut short, as its reason. The same failure in
// several jobs on one day shares one decision: the first raises it and the rest comment on it.
import { createHash } from "node:crypto";
import { normalizeError } from "../bugs/fingerprint.ts";
import { ConfigError, errorMessage, HostDeadlineError, QuiverToolError, RateLimitError, SpendUnavailableError, TimeoutError } from "../errors.ts";
import type { JobDefinition } from "../job.ts";
import type { QuiverClient } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { RateLimitStop } from "../util/backoff.ts";

/** The action skill carry-out routes a run-failure answer by. */
export const RUN_FAILURE_SKILL = "artemis:run-failure";

export const RETRY_OPTION = "Retry now";
export const PAUSE_OPTION = "Pause this job";
export const DISMISS_OPTION = "Dismiss";
export const FAILURE_OPTIONS: readonly string[] = Object.freeze([RETRY_OPTION, PAUSE_OPTION, DISMISS_OPTION]);

/** What a retry needs to run a job the way the failed run did. */
export interface FailureReplay {
  /** The trigger's inputs (a deploy event). */
  inputs?: Record<string, unknown>;
  /** An audience given for this run instead of the job's. */
  audience?: string;
}

/** Inputs larger than this are not stored on the decision; a retry then can't replay the run. */
const MAX_REPLAY_CHARS = 8_000;

/** How many decisions one failure may raise in a day: a new one only after the last was answered. */
const MAX_GENERATIONS = 5;
const MAX_REASON_CHARS = 300;

const STEP_LABELS: Readonly<Record<string, string>> = Object.freeze({
  start: "start",
  pre: "preparation",
  context: "context",
  prompt: "prompt",
  agent: "drafting",
  score: "scoring",
  review: "review",
  decisions: "decision",
  finish: "finishing",
});

export function stepLabel(stepName: string): string {
  return STEP_LABELS[stepName] ?? stepName;
}

const PROGRAMMING_ERRORS = ["TypeError", "ReferenceError", "RangeError", "SyntaxError"];

/** One plain sentence (or two) about what went wrong and whose problem it is. */
export function failureSummary(stepName: string, err: unknown): string {
  const label = stepLabel(stepName);
  const step = `The ${label} step failed.`;
  if (err instanceof HostDeadlineError) {
    const why = err.message.replace(/^Stopped at [^:]+: /, "").replace(/^./, (c) => c.toUpperCase());
    return `The run stopped at the ${label} step so it could finish cleanly before its time ran out. ${why} A retry would run into the same limit unless the plan, the job's work or its timeout changes first, so Retry now isn't offered: pause the job until that's done, or dismiss this.`;
  }
  if (err instanceof TimeoutError) return `The run ran out of time at the ${label} step. A retry often works; if it keeps happening, raise the job's timeout.`;
  if (err instanceof RateLimitError || err instanceof RateLimitStop) {
    const who = err.service === "quiver" ? "Quiver" : `The model provider (${err.service})`;
    return `${who} kept turning the agent away at the ${label} step (rate limit). A retry later usually works.`;
  }
  if (err instanceof SpendUnavailableError) return "The agent couldn't read today's spend from Quiver, so it stopped before spending anything. A retry usually works.";
  if (err instanceof ConfigError) return `${step} The agent's settings need a fix: run artemis doctor to see what.`;
  if (err instanceof QuiverToolError) return `${step} Quiver turned down one of the agent's calls. A retry may work; if not, this looks like a bug in the agent.`;
  if (stepName === "score" || stepName === "review" || (err instanceof Error && PROGRAMMING_ERRORS.includes(err.name))) {
    return `${step} This looks like a bug in the agent, not your setup.`;
  }
  return `${step} A retry may work; if it fails again, this looks like a bug in the agent.`;
}

/**
 * The error, short and whole: anything from the first JSON-looking fragment on is dropped
 * (no half objects), then it is cut at a word boundary.
 */
export function shortError(error: string, max = MAX_REASON_CHARS): string {
  const at = error.search(/[{[]/);
  let head = at >= 0 ? error.slice(0, at).replace(/[\s:,(]+$/, "") : error;
  if (at >= 0) head = head ? `${head} (model output left out)` : "The model's output could not be read.";
  head = head.replace(/\s+/g, " ").trim();
  if (head.length <= max) return head;
  const cut = head.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}

/** Same step, same kind of error, same wording (ids, numbers and JSON aside): same fingerprint. */
export function failureFingerprint(stepName: string, err: unknown, error: string): string {
  const name = err instanceof Error ? err.name : "Error";
  const at = error.search(/[{[]/);
  const head = normalizeError(at >= 0 ? error.slice(0, at) : error);
  return createHash("sha256").update([stepName, name, head].join("\n")).digest("hex").slice(0, 16);
}

/** A run id as a key segment: Quiver's reserved `#` and anything else odd become dashes. */
function keySegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "run";
}

/** A caller key Quiver accepts: no `auto:` or `score:` prefix, no `#`. */
export function failureKey(fingerprint: string, day: string, generation = 1): string {
  return `run-failure:${fingerprint}:${day}${generation > 1 ? `:${generation}` : ""}`;
}

/**
 * Raises the run-failure decision, or links this run to the same failure's pending decision
 * from earlier today with a comment. Returns the decision id; throws when Quiver refuses.
 */
export async function raiseFailureDecision(opts: {
  quiver: QuiverClient;
  log: RunLog;
  job: JobDefinition;
  runId: string;
  stepName: string;
  err: unknown;
  error: string;
  now: Date;
  replay?: FailureReplay;
}): Promise<string> {
  const { quiver, log, job, runId, stepName, err, error } = opts;
  // A run with its own inputs or audience is retried as itself, so it gets its own decision.
  const replay = opts.replay ?? {};
  const own = Boolean(replay.inputs || replay.audience);
  const inputsFit = !replay.inputs || JSON.stringify(replay.inputs).length <= MAX_REPLAY_CHARS;
  const replayParams = {
    ...(replay.inputs && inputsFit ? { inputs: replay.inputs } : {}),
    ...(replay.inputs && !inputsFit ? { replay: "unavailable" } : {}),
    ...(replay.audience ? { audience: replay.audience } : {}),
  };
  const fingerprint = failureFingerprint(stepName, err, error);
  const day = opts.now.toISOString().slice(0, 10);
  const label = stepLabel(stepName);
  const perRun = `:run-${keySegment(runId)}`;
  const raise = (key: string) =>
    quiver.raiseDecision({
      type: "pick_one",
      question: err instanceof HostDeadlineError ? `${job.name} ran out of time at the ${label} step. What should the agent do?` : `${job.name} failed at the ${label} step. What should the agent do?`,
      summary: failureSummary(stepName, err),
      reason: shortError(error),
      // A retry of a run that ran out of time would hit the same limit: it isn't offered.
      options: err instanceof HostDeadlineError ? [PAUSE_OPTION, DISMISS_OPTION] : [...FAILURE_OPTIONS],
      idempotency_key: key.slice(0, 200),
      created_by: `artemis:${job.skill}`,
      action: { skill: RUN_FAILURE_SKILL, params: { job: job.name, step: stepName, fingerprint, ...replayParams } },
    });
  for (let generation = 1; generation <= MAX_GENERATIONS; generation += 1) {
    const raised = await raise(`${failureKey(fingerprint, day, generation)}${own ? perRun : ""}`);
    if (raised.created) return raised.id;
    // An earlier run raised it today. Still waiting for a person: add this run to it. Only an
    // agent key comments: from a person's key, Quiver takes the comment as that person's answer.
    const status = raised.status ?? (await currentStatus(quiver, log, raised.id));
    if (status === "pending") {
      const commented = await quiver.isAgentKey();
      if (commented) {
        await quiver
          .commentDecision(raised.id, `${job.name} failed the same way at the ${label} step (run ${runId}). Your answer covers it too.`)
          .catch((e: unknown) => log.event("failure.link_failed", { decision_id: raised.id, error: errorMessage(e) }, "warn"));
      }
      log.event("failure.linked", { decision_id: raised.id, fingerprint, commented });
      return raised.id;
    }
    // Already answered or closed: this is a new occurrence, so ask again under the next key.
  }
  // Every generation today was answered already: ask once more for this run alone.
  log.event("failure.generations_exhausted", { fingerprint, generations: MAX_GENERATIONS }, "warn");
  const overflow = await raise(`${failureKey(fingerprint, day)}:overflow${perRun}`);
  return overflow.id;
}

/** The decision's status from get_decision; "pending" when it can't be read, so the run is still linked. */
async function currentStatus(quiver: QuiverClient, log: RunLog, id: string): Promise<string> {
  try {
    return (await quiver.getDecision(id)).status;
  } catch (err) {
    log.event("failure.status_unknown", { decision_id: id, error: errorMessage(err) }, "warn");
    return "pending";
  }
}
