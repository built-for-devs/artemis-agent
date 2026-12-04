// A failed run's "Retry now": run every job that failed this way again, forced.
//
// Each job's progress is recorded in Quiver's run state under retry:decision-<id>, so it holds
// across cycles, instances and crashes:
// - started:<job> before the job runs (or is dispatched); nothing runs unless it was written,
// - done:<job> once it has had its attempt (finished, failed, or a final refusal such as paused);
//   a dispatched job is done only when a later cycle finds its run,
// - byhand:<job> once a "run it by hand" comment was posted,
// - capped:<job>:<day> once a "spend cap" comment was posted that day.
// A job started but not done (dispatched, or the cycle died) is checked against list_runs: any
// run of it that started after the decision was answered counts as its attempt, a scheduled run
// included, except a run the spend cap stopped. A "locked" refusal records nothing, so the job
// runs next cycle. The decision closes only when every job is done; otherwise it stays answered.
import { HOST_RESERVE_SEC } from "../hosts/function-limit.ts";
import { AuthError, errorMessage, QuiverUnreachableError, SpendCapError } from "../errors.ts";
import type { Decision, QuiverClient } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";

/** What a retried job reports back. */
export interface RetryResult {
  status: "done" | "failed" | "refused";
  reason?: string;
  /** The run found nothing to do; its line says why. */
  nothingNew?: string;
  /** The run stopped at the day spend cap before doing anything. */
  spendCap?: boolean;
}

export interface Replay {
  inputs?: Record<string, unknown>;
  audience?: string;
}

/**
 * What starting a job in its own invocation gave back:
 * - accepted: the host answered 2xx and runs the job after the response (not yet confirmed),
 * - refused: the handler checked first and would refuse it ("paused", "locked"),
 * - unavailable: the host can't run it after answering (no waitUntil); carry-out runs it itself,
 * - error: any other answer,
 * - timeout: no answer in time; the job may be running.
 */
export type DispatchResult =
  | { kind: "accepted" }
  | { kind: "refused"; reason: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "error"; reason: string }
  | { kind: "timeout"; reason: string };

/** Starts a job in its own invocation (Vercel). Throwing counts as a timeout. */
export type DispatchJob = (job: string, ref: { decisionId: string }) => Promise<DispatchResult>;

export interface RetryPlan {
  job: string;
  inputs?: Record<string, unknown>;
  audience?: string;
  replayable: boolean;
}

export interface RetryContext {
  quiver: QuiverClient;
  log: RunLog | undefined;
  now: () => Date;
  /** Runs a job inline, forced, under its own run. */
  runJob: ((job: string, replay: Replay) => Promise<RetryResult>) | undefined;
  dispatchJob: DispatchJob | undefined;
  /** Time an inline run needs, including the completion after it. */
  needMs: (job: string) => number;
  /** The message to give when the job can never finish inside the host's limit (a known job whose timeout plus the completion is past it); undefined otherwise. */
  neverFits?: (job: string) => string | undefined;
  /** The whole cycle's time; a job needing more can never run inline. */
  budgetMs: number;
  remainingMs: () => number;
  span: <T>(name: string, attrs: Record<string, string>, fn: () => Promise<T>) => Promise<T>;
}

export type RetryOutcome =
  /** Every job had its attempt: close the decision with this note. */
  | { kind: "close"; note: string; ranAny: boolean }
  /** Leave the decision answered for a later cycle. */
  | { kind: "leave"; reason: string };

/** The run-state source recording a run-failure decision's retries. */
export function retrySource(decisionId: string): string {
  return `retry:decision-${decisionId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}`.slice(0, 128);
}

/** The run_started refusal that means another run holds the job's lock: try again later. */
const LOCKED = "locked";
/** A failed run the day spend cap stopped: never counted as the retry. */
const SPEND_CAP_ERROR = /^spend cap reached/i;
/** When a decision carries no time at all, runs from this far back count. */
const NO_TIME_WINDOW_MS = 86_400_000;
/** list_runs page for one job's runs since the answer. */
const JOB_RUNS = 50;
/** list_runs' largest page; Quiver has no cursor, so runs are filtered by time instead. */
const RUN_PAGE = 200;

/** What a person runs instead when carry-out can't retry a job. */
export function byHand(job: string, why: string): string {
  return `${why} Run it by hand: npm run run -- ${job} --force (or call the job's cron URL with ?force=1).`;
}

/** Said once about a job (or a skill's job) that can never finish inside the host's limit, so carry-out won't run it. */
export function neverFitsMessage(job: string, host: { sec: number; label: string; canRaise: boolean }): string {
  return `${job} can't finish before the agent's ${host.sec - HOST_RESERVE_SEC} s cutoff on ${host.label}, so carry-out won't rerun it, and the decision stays answered. ${host.canRaise ? "Raise the plan" : "Lower the work"}, or run it by hand with npm run run -- ${job} --force.`;
}

export function spendCapComment(job: string): string {
  return `${job} hit today's spend cap; will retry tomorrow.`;
}

function linksDecision(run: Record<string, unknown>, id: string): boolean {
  const produced = (run["summary"] as { produced?: unknown } | null | undefined)?.produced;
  return Array.isArray(produced) && produced.some((p) => (p as { kind?: unknown })?.kind === "decision" && (p as { id?: unknown }).id === id);
}

/**
 * The decision's own job plus every job whose failed run linked to it, or null when list_runs
 * can't be read (acting on one job then would leave the others out). A linked run finishes after
 * the decision exists, so older runs are skipped; a full page still inside that window is
 * logged as possibly partial.
 */
export async function sharedJobs(quiver: QuiverClient, log: RunLog | undefined, d: Decision, job: string): Promise<string[] | null> {
  let runs: Record<string, unknown>[];
  try {
    runs = await quiver.listRuns({ status: "failed", limit: RUN_PAGE });
  } catch (err) {
    log?.event("carryout.list_runs_failed", { decision_id: d.id, error: errorMessage(err) }, "warn");
    return null;
  }
  const created = Date.parse(d.created_at ?? "");
  const recent = Number.isNaN(created) ? runs : runs.filter((r) => !(Date.parse(String(r["finished_at"] ?? r["started_at"] ?? "")) < created));
  if (runs.length >= RUN_PAGE && recent.length === runs.length) {
    log?.event("carryout.shared_jobs_partial", { decision_id: d.id, listed: runs.length }, "warn");
  }
  const linked = recent.filter((r) => linksDecision(r, d.id)).map((r) => String(r["job"] ?? "")).filter(Boolean);
  return [...new Set([job, ...linked])];
}

class Retry {
  private readonly ctx: RetryContext;
  private readonly d: Decision;
  private readonly plan: RetryPlan;
  private readonly source: string;
  private seen = new Set<string>();
  private readonly lines: string[] = [];
  private readonly earlier: string[] = [];
  private readonly pending: string[] = [];

  constructor(ctx: RetryContext, d: Decision, plan: RetryPlan) {
    this.ctx = ctx;
    this.d = d;
    this.plan = plan;
    this.source = retrySource(d.id);
  }

  private day(): string {
    return this.ctx.now().toISOString().slice(0, 10);
  }

  /** A mark that can't be written is logged, never thrown: it must not fail the decision. Returns whether it was written. */
  private async mark(key: string): Promise<boolean> {
    try {
      await this.ctx.quiver.markSeen(this.source, [key]);
      this.seen.add(key);
      return true;
    } catch (err) {
      this.ctx.log?.event("carryout.retry_mark_failed", { decision_id: this.d.id, key, error: errorMessage(err) }, "warn");
      return false;
    }
  }

  /** Whether this key may comment: from a person's key, Quiver takes a comment as their answer. */
  private agentKey: Promise<boolean> | undefined;

  private async comment(key: string, body: string): Promise<void> {
    if (this.seen.has(key)) return;
    this.agentKey ??= this.ctx.quiver.isAgentKey();
    if (!(await this.agentKey)) {
      this.ctx.log?.event("carryout.comment_skipped", { decision_id: this.d.id, reason: "not an agent key", body }, "warn");
      return;
    }
    this.ctx.log?.event("carryout.retry_comment", { decision_id: this.d.id, body }, "warn");
    try {
      await this.ctx.quiver.commentDecision(this.d.id, body);
    } catch (err) {
      this.ctx.log?.event("carryout.comment_failed", { decision_id: this.d.id, error: errorMessage(err) }, "warn");
      return;
    }
    await this.mark(key);
  }

  /**
   * The job's runs since the decision was answered (created, when no answer time is given; the
   * last day when neither is). Any run counts, a scheduled one included. A run the spend cap
   * stopped is reported apart: it is not the retry. Throws when list_runs fails.
   */
  private async runSinceAnswer(job: string): Promise<{ run: Record<string, unknown> | null; cappedToday: boolean }> {
    const given = [this.d.answered_at, this.d.created_at].map((t) => Date.parse(t ?? "")).find((t) => !Number.isNaN(t));
    const since = given ?? this.ctx.now().getTime() - NO_TIME_WINDOW_MS;
    const runs = (await this.ctx.quiver.listRuns({ job, limit: JOB_RUNS })).filter((r) => Date.parse(String(r["started_at"] ?? "")) > since);
    const capped = (r: Record<string, unknown>) => r["status"] === "failed" && SPEND_CAP_ERROR.test(String(r["error"] ?? ""));
    return {
      run: runs.find((r) => !capped(r)) ?? null,
      cappedToday: runs.some((r) => capped(r) && String(r["started_at"] ?? "").startsWith(this.day())),
    };
  }

  async run(): Promise<RetryOutcome> {
    const jobs = await sharedJobs(this.ctx.quiver, this.ctx.log, this.d, this.plan.job);
    if (!jobs) return { kind: "leave", reason: "list_runs unreadable: can't tell which jobs failed this way" };
    // Today's cap comment only: a capped run from an earlier day is told apart by list_runs.
    const keys = jobs.flatMap((j) => [`started:${j}`, `done:${j}`, `byhand:${j}`, `never:${j}`, `capped:${j}:${this.day()}`]);
    try {
      this.seen = new Set((await this.ctx.quiver.lastSeen(this.source, keys)).seen);
    } catch (err) {
      // Without the record a job could run twice; wait for the next cycle.
      return { kind: "leave", reason: `run state unreadable: ${errorMessage(err)}` };
    }
    // The day cap stopped a retry today: every job would stop the same way until tomorrow.
    if (jobs.some((j) => this.seen.has(`capped:${j}:${this.day()}`))) return { kind: "leave", reason: "a retry hit today's spend cap; retrying tomorrow" };
    for (const job of jobs) {
      if (this.seen.has(`done:${job}`)) {
        this.earlier.push(job);
        continue;
      }
      const left = await this.job(job);
      if (left) return left;
    }
    this.ctx.log?.event("carryout.retried", { decision_id: this.d.id, results: this.lines, waiting: this.pending });
    if (this.pending.length > 0) return { kind: "leave", reason: `waiting on ${this.pending.join(", ")}` };
    const earlier = this.earlier.length > 0 ? [`${this.earlier.join(", ")} had ${this.earlier.length === 1 ? "its attempt" : "their attempts"} in an earlier cycle`] : [];
    const all = [...this.lines, ...earlier];
    return { kind: "close", note: all.length > 0 ? `Retried: ${all.join("; ")}.`.slice(0, 2000) : "", ranAny: all.length > 0 };
  }

  /** Handles one job not yet done; returns an outcome only when the whole decision must wait. */
  private async job(job: string): Promise<RetryOutcome | null> {
    // Dispatched, a cycle died after starting it, or someone ran it by hand: a run since the answer is its attempt.
    if (this.seen.has(`started:${job}`) || this.seen.has(`byhand:${job}`)) {
      let found: Awaited<ReturnType<Retry["runSinceAnswer"]>>;
      try {
        found = await this.runSinceAnswer(job);
      } catch (err) {
        return { kind: "leave", reason: `list_runs unreadable for ${job}: ${errorMessage(err)}` };
      }
      if (found.run) {
        this.lines.push(`${job} started in an earlier cycle (run ${String(found.run["id"] ?? "?")}, ${String(found.run["status"] ?? "unknown")})`);
        await this.mark(`done:${job}`);
        return null;
      }
      if (found.cappedToday) return this.capped(job);
    }
    if (job === this.plan.job && !this.plan.replayable) {
      await this.comment(`byhand:${job}`, byHand(job, "This run was started by an event too large to keep on the decision, so carry-out can't replay it."));
      this.pending.push(job);
      return null;
    }
    const replay: Replay = job === this.plan.job ? { ...(this.plan.inputs ? { inputs: this.plan.inputs } : {}), ...(this.plan.audience ? { audience: this.plan.audience } : {}) } : {};
    if (this.ctx.dispatchJob) return this.dispatch(job, replay);
    return this.inline(job, replay);
  }

  /** A refusal that won't change by waiting (paused, …): said in a comment, since the decision may close in a later cycle. */
  private async finalRefusal(job: string, reason: string): Promise<null> {
    const line = describe(job, { status: "refused", reason });
    this.lines.push(line);
    await this.comment(`refused:${job}`, `${line}.`);
    await this.mark(`done:${job}`);
    return null;
  }

  /** The day cap stopped this job's retry today: one comment, and the decision waits for tomorrow. */
  private async capped(job: string): Promise<RetryOutcome> {
    await this.comment(`capped:${job}:${this.day()}`, spendCapComment(job));
    return { kind: "leave", reason: "a retry hit today's spend cap; retrying tomorrow" };
  }

  /** Starts the job in its own invocation. It counts as done only once a later cycle finds its run. */
  private async dispatch(job: string, replay: Replay): Promise<RetryOutcome | null> {
    if (!(await this.mark(`started:${job}`))) {
      this.pending.push(job);
      return null;
    }
    let res: DispatchResult;
    try {
      res = await this.ctx.dispatchJob!(job, { decisionId: this.d.id });
    } catch (err) {
      res = { kind: "timeout", reason: errorMessage(err) };
    }
    this.ctx.log?.event("carryout.dispatched", { decision_id: this.d.id, job, result: res.kind, ...("reason" in res ? { reason: res.reason } : {}) }, res.kind === "accepted" ? "info" : "warn");
    switch (res.kind) {
      case "accepted":
      case "timeout":
        // Running (or maybe running): the next cycle's list_runs decides.
        this.pending.push(job);
        return null;
      case "refused":
        if (res.reason === LOCKED) {
          this.pending.push(job);
          return null;
        }
        return this.finalRefusal(job, res.reason);
      case "unavailable":
        return this.inline(job, replay);
      case "error":
        await this.comment(`byhand:${job}`, byHand(job, `Carry-out couldn't start ${job} in its own run (${res.reason}).`));
        this.pending.push(job);
        return null;
    }
  }

  private async inline(job: string, replay: Replay): Promise<RetryOutcome | null> {
    if (!this.ctx.runJob) return { kind: "leave", reason: "retrying a job is not available in this carry-out" };
    // A job that can never finish in the host's limit is said so once and left answered, as a skill rerun is.
    const never = this.ctx.neverFits?.(job);
    if (never) {
      await this.comment(`never:${job}`, never);
      this.pending.push(job);
      return null;
    }
    const need = this.ctx.needMs(job);
    if (need > this.ctx.budgetMs) {
      await this.comment(`byhand:${job}`, byHand(job, "This job is too long to retry from carry-out on this plan."));
      this.pending.push(job);
      return null;
    }
    if (this.ctx.remainingMs() < need) {
      this.pending.push(job);
      return null;
    }
    // Without the mark a crash here could run the job twice: wait for the next cycle.
    if (!this.seen.has(`started:${job}`) && !(await this.mark(`started:${job}`))) {
      this.pending.push(job);
      return null;
    }
    const res = await this.runOne(job, replay);
    if (res.status === "refused" && res.reason === LOCKED) {
      // Another run holds the lock: nothing ran, so nothing is recorded as done.
      this.lines.push(`${job} is running already; it is retried next cycle`);
      this.pending.push(job);
      return null;
    }
    if (res.spendCap) return this.capped(job);
    if (res.status === "refused") return this.finalRefusal(job, res.reason ?? "refused");
    this.lines.push(describe(job, res));
    await this.mark(`done:${job}`);
    return null;
  }

  private async runOne(job: string, replay: Replay): Promise<RetryResult> {
    try {
      return await this.ctx.span("carryout.retry", { "artemis.decision_id": this.d.id, "artemis.job": job }, () => this.ctx.runJob!(job, replay));
    } catch (err) {
      const cause = rootCause(err);
      if (cause instanceof QuiverUnreachableError || (cause instanceof AuthError && cause.service === "quiver") || cause instanceof SpendCapError) throw cause;
      return { status: "failed", reason: `could not be retried: ${errorMessage(cause)}` };
    }
  }
}

function describe(job: string, res: RetryResult): string {
  if (res.status === "refused") return `${job} was not retried (${res.reason ?? "refused"})`;
  if (res.status === "failed") return `${job} ran again and failed (${res.reason ?? "see its run"})`;
  return res.nothingNew ? `${job} ran again and found nothing to do (${res.nothingNew.replace(/\.$/, "")})` : `${job} ran again and finished`;
}

export function rootCause(err: unknown): unknown {
  let e = err;
  for (let i = 0; i < 5 && e && typeof e === "object" && "original" in e; i += 1) e = (e as { original: unknown }).original;
  return e;
}

export function retryJobs(ctx: RetryContext, d: Decision, plan: RetryPlan): Promise<RetryOutcome> {
  return new Retry(ctx, d, plan).run();
}
