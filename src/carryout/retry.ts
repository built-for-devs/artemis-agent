// A failed run's "Retry now": run every job that failed this way again, forced.
//
// Each job's progress is recorded in Quiver's run state under retry:decision-<id>, so it holds
// across cycles, instances and crashes:
// - started:<job> before the job runs (or is dispatched),
// - done:<job> once it has had its attempt (finished, failed, or a final refusal such as paused),
// - byhand:<job> once a "run it by hand" comment was posted,
// - capped:<job>:<day> once a "spend cap" comment was posted that day.
// A job started but not done (the cycle died) is checked against list_runs: a run of it that
// started after the decision was answered counts as its attempt. A lock refusal records nothing,
// so the job runs next cycle. The decision closes only when every job is done; otherwise it
// stays answered.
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

/** Starts a job in its own invocation (Vercel); ok means the host accepted it (2xx). */
export type DispatchJob = (job: string, ref: { decisionId: string }) => Promise<{ ok: true } | { ok: false; reason: string }>;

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

const LOCKED = /lock|already running/i;
/** list_runs' largest page; Quiver has no cursor, so runs are filtered by time instead. */
const RUN_PAGE = 200;

/** What a person runs instead when carry-out can't retry a job. */
export function byHand(job: string, why: string): string {
  return `${why} Run it by hand: npm run run -- ${job} --force (or call the job's cron URL with ?force=1).`;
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

  /** A mark that can't be written is logged, never thrown: it must not fail the decision. */
  private async mark(key: string): Promise<void> {
    this.seen.add(key);
    try {
      await this.ctx.quiver.markSeen(this.source, [key]);
    } catch (err) {
      this.ctx.log?.event("carryout.retry_mark_failed", { decision_id: this.d.id, key, error: errorMessage(err) }, "warn");
    }
  }

  private async comment(key: string, body: string): Promise<void> {
    if (this.seen.has(key)) return;
    this.ctx.log?.event("carryout.retry_comment", { decision_id: this.d.id, body }, "warn");
    try {
      await this.ctx.quiver.commentDecision(this.d.id, body);
    } catch (err) {
      this.ctx.log?.event("carryout.comment_failed", { decision_id: this.d.id, error: errorMessage(err) }, "warn");
      return;
    }
    await this.mark(key);
  }

  /** A run of the job that started after the decision was answered, or null. Throws when list_runs fails. */
  private async runSinceAnswer(job: string): Promise<Record<string, unknown> | null> {
    const since = Date.parse(this.d.answered_at ?? this.d.created_at ?? "");
    const runs = await this.ctx.quiver.listRuns({ job, limit: 20 });
    return runs.find((r) => Date.parse(String(r["started_at"] ?? "")) > since) ?? null;
  }

  async run(): Promise<RetryOutcome> {
    const jobs = await sharedJobs(this.ctx.quiver, this.ctx.log, this.d, this.plan.job);
    if (!jobs) return { kind: "leave", reason: "list_runs unreadable: can't tell which jobs failed this way" };
    const keys = jobs.flatMap((j) => [`started:${j}`, `done:${j}`, `byhand:${j}`, `capped:${j}:${this.day()}`]);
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
    const earlier = this.earlier.length > 0 ? [`${this.earlier.join(", ")} retried in an earlier cycle`] : [];
    const all = [...this.lines, ...earlier];
    return { kind: "close", note: all.length > 0 ? `Retried: ${all.join("; ")}.`.slice(0, 2000) : "", ranAny: all.length > 0 };
  }

  /** Handles one job not yet done; returns an outcome only when the whole decision must wait. */
  private async job(job: string): Promise<RetryOutcome | null> {
    // A cycle died after starting it, or someone ran it by hand: a run since the answer is its attempt.
    if ((this.seen.has(`started:${job}`) || this.seen.has(`byhand:${job}`)) && !this.cappedBefore(job)) {
      let found: Record<string, unknown> | null;
      try {
        found = await this.runSinceAnswer(job);
      } catch (err) {
        return { kind: "leave", reason: `list_runs unreadable for ${job}: ${errorMessage(err)}` };
      }
      if (found) {
        this.lines.push(`${job} started in an earlier cycle (run ${String(found["id"] ?? "?")}, ${String(found["status"] ?? "unknown")})`);
        await this.mark(`done:${job}`);
        return null;
      }
    }
    if (job === this.plan.job && !this.plan.replayable) {
      await this.comment(`byhand:${job}`, byHand(job, "This run was started by an event too large to keep on the decision, so carry-out can't replay it."));
      this.pending.push(job);
      return null;
    }
    const replay: Replay = job === this.plan.job ? { ...(this.plan.inputs ? { inputs: this.plan.inputs } : {}), ...(this.plan.audience ? { audience: this.plan.audience } : {}) } : {};
    if (this.ctx.dispatchJob) return this.dispatch(job);
    return this.inline(job, replay);
  }

  /** A spend-cap comment from an earlier day: the started mark belongs to that capped run. */
  private cappedBefore(job: string): boolean {
    return [...this.seen].some((k) => k.startsWith(`capped:${job}:`) && k !== `capped:${job}:${this.day()}`);
  }

  private async dispatch(job: string): Promise<null> {
    await this.mark(`started:${job}`);
    let res: Awaited<ReturnType<DispatchJob>>;
    try {
      res = await this.ctx.dispatchJob!(job, { decisionId: this.d.id });
    } catch (err) {
      res = { ok: false, reason: errorMessage(err) };
    }
    if (res.ok) {
      this.lines.push(`${job} started in its own run`);
      await this.mark(`done:${job}`);
      return null;
    }
    this.ctx.log?.event("carryout.dispatch_failed", { decision_id: this.d.id, job, reason: res.reason }, "warn");
    await this.comment(`byhand:${job}`, byHand(job, `Carry-out couldn't start ${job} in its own run (${res.reason}).`));
    this.pending.push(job);
    return null;
  }

  private async inline(job: string, replay: Replay): Promise<RetryOutcome | null> {
    if (!this.ctx.runJob) return { kind: "leave", reason: "retrying a job is not available in this carry-out" };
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
    await this.mark(`started:${job}`);
    const res = await this.runOne(job, replay);
    if (res.status === "refused" && LOCKED.test(res.reason ?? "")) {
      // Another run holds the lock: nothing ran, so nothing is recorded as done.
      this.lines.push(`${job} is running already; it is retried next cycle`);
      this.pending.push(job);
      return null;
    }
    if (res.spendCap) {
      await this.comment(`capped:${job}:${this.day()}`, spendCapComment(job));
      return { kind: "leave", reason: "a retry hit today's spend cap; retrying tomorrow" };
    }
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
