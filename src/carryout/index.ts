// Carry-out: answered decisions → actions. One decision at a time, in order of answer,
// never in parallel; one connector at a time. A 429 backs off 1 then 5 minutes, then stops
// that connector and leaves its decisions answered for the next cycle. Per-connector
// ceilings (adapters/<name>/limits.ts) are counted from decisions completed in Quiver.
//
// Safety rules:
// - The cycle stops picking up decisions when the next one's worst case no longer fits
//   before the deadline; the rest stay answered.
// - A connector result is recorded (in memory and in the run log) before complete_decision,
//   and only complete_decision is retried: the connector call is never made twice.
// - Every outbound call carries the decision id; posts are skipped when get_decision shows
//   the decision was already carried out.
// - A spend cap stops the cycle (one decision a day explains it); a connector 401/403
//   pauses carryout-<connector> until `artemis doctor` passes for it.
import { LIMITS } from "../adapters/index.ts";
import type { BugReport } from "../bugs/contract.ts";
import type { ConnectorName, Outbound, OutboundResult } from "../connectors/index.ts";
import { HOST_RESERVE_SEC, type HostLimit } from "../hosts/function-limit.ts";
import { AuthError, errorMessage, QuiverUnreachableError, SpendCapError } from "../errors.ts";
import type { Decision, QuiverClient } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { RateLimitStop, withBackoff, type Sleep } from "./backoff.ts";
import { attemptMs, completionMs, DEFAULT_CALL_TIMEOUT_MS, worstCaseMs } from "./budget.ts";
import { completeWithRetry, retryWrite } from "./complete.ts";
import { stepLabel } from "../runner/failure.ts";
import { neverFitsMessage, retryJobs, rootCause, sharedJobs, type DispatchJob, type Replay, type RetryResult } from "./retry.ts";
import { ACK_SKILL, planFor, RESUME_SKILL, type CarryPlan } from "./route.ts";

export { retrySource } from "./retry.ts";

export interface CarryoutDeps {
  quiver: QuiverClient;
  outbound: Outbound;
  /** Sends an approved bug report with Quiver's report_bug; returns the issue URL when there is one. */
  reportBug?: (report: BugReport) => Promise<{ resultUrl?: string }>;
  /** Runs a skill with the decision's answer as input; returns the result URL when there is one. */
  rerunSkill: (skill: string, inputs: Record<string, unknown>, decision: Decision) => Promise<{ resultUrl?: string }>;
  sleep: Sleep;
  now: () => Date;
  log?: RunLog;
  /** Wraps each action in a telemetry span. */
  span?: <T>(name: string, attrs: Record<string, string>, fn: () => Promise<T>) => Promise<T>;
  /** When the cycle must be finished (its lock time). No deadline when omitted. */
  deadline?: Date;
  /**
   * When long work (a skill rerun, a job run inline) must be finished, where the host stops the
   * function outright: the host's limit less the agent's reserve, so what follows the cycle
   * (bug flush, run_finished) still fits. Short items (a connector call, a dispatch) are held to
   * `deadline` only. Defaults to `deadline`.
   */
  workDeadline?: Date;
  /** The host's function limit, where it stops functions outright: a rerun that can never fit in it is closed, not waited on. */
  hostLimit?: HostLimit;
  /** The job that runs a skill, for naming it to a person. Undefined when no job in this agent runs it. */
  jobFor?: (skill: string) => string | undefined;
  /** Whether this agent has a job by this name (a retried job's timeout is only known then). */
  hasJob?: (job: string) => boolean;
  /** The per-call timeout outbound and Quiver calls use, for worst-case estimates. */
  callTimeoutMs?: number;
  /** Worst-case time of re-running a skill (its job's timeout). */
  rerunMs?: (skill: string) => number;
  /** Connector results already obtained, by decision id; shared across cycles in a long-lived process. */
  results?: Map<string, OutboundResult>;
  /** Runs a job now, forced (a failed run's "Retry now"), with the failed run's inputs and audience. */
  runJob?: (job: string, replay: Replay) => Promise<RetryResult>;
  /** Starts a retried job in its own invocation instead (Vercel). Takes precedence over runJob. */
  dispatchJob?: DispatchJob;
  /** Worst-case time of running a job (its timeout). */
  jobMs?: (job: string) => number;
}

export interface CarryoutSummary {
  done: string[];
  declined: string[];
  failed: string[];
  deferred: { id: string; connector: ConnectorName; reason: string }[];
  /** Not picked up this cycle (deadline or spend cap); still answered. */
  left: string[];
  /** Carried out, but complete_decision kept failing; the result is in the run log. */
  unrecorded: string[];
  newDecisions: string[];
  /** Why the cycle stopped early, when it did. */
  stopped?: string;
}

const DAY_MS = 86_400_000;
const DEFAULT_RERUN_MS = 600_000;

/** The job name a connector is paused under (Quiver job names are lowercase slugs, no colon). */
export function connectorJob(connector: ConnectorName): string {
  return `carryout-${connector}`;
}

/** The run-state source holding a decision's outbound marker (Quiver sources are lowercase slugs). */
export function outboundSource(decisionId: string): string {
  return `outbound:decision-${decisionId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}`.slice(0, 128);
}

/** decision:<id>:<result url>, the marker written right after a connector call succeeds. */
export function outboundMarker(decisionId: string, resultUrl: string): string {
  return `decision:${decisionId}:${resultUrl}`.slice(0, 500);
}

export function waitNote(d: Decision, now: Date, reason?: string): string | undefined {
  if (!d.answered_at) return undefined;
  const waited = now.getTime() - Date.parse(d.answered_at);
  if (!(waited > DAY_MS)) return undefined;
  const hours = Math.round(waited / 3_600_000);
  return `Carried out ${hours}h after it was answered${reason ? `: ${reason}` : ": the agent's carry-out had not run or was held by connector limits"}.`;
}

class Cycle {
  readonly summary: CarryoutSummary = { done: [], declined: [], failed: [], deferred: [], left: [], unrecorded: [], newDecisions: [] };
  private readonly stopped = new Map<ConnectorName, string>();
  private readonly usage = new Map<ConnectorName, number>();
  private readonly results: Map<string, OutboundResult>;
  private readonly callMs: number;
  private readonly deps: CarryoutDeps;
  /** The whole cycle's time for long work, from start to its deadline. */
  private readonly budgetMs: number;

  constructor(deps: CarryoutDeps) {
    this.deps = deps;
    const work = deps.workDeadline ?? deps.deadline;
    this.budgetMs = work ? work.getTime() - deps.now().getTime() : Number.POSITIVE_INFINITY;
    this.results = deps.results ?? new Map();
    this.callMs = deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  private remainingMs(): number {
    return this.deps.deadline ? this.deps.deadline.getTime() - this.deps.now().getTime() : Number.POSITIVE_INFINITY;
  }

  /** Time left for long work (reruns, inline jobs). */
  private workRemainingMs(): number {
    const work = this.deps.workDeadline ?? this.deps.deadline;
    return work ? work.getTime() - this.deps.now().getTime() : Number.POSITIVE_INFINITY;
  }

  /** A wait fits when the wait, one more attempt and the completion still fit. */
  private canWait(plan: CarryPlan | null): (ms: number) => boolean {
    const after = (plan ? attemptMs(plan, this.estimates()) : 0) + completionMs(this.callMs);
    return (ms) => this.remainingMs() - ms >= after;
  }

  private estimates() {
    return { callTimeoutMs: this.callMs, rerunMs: this.deps.rerunMs ?? (() => DEFAULT_RERUN_MS), ...(this.deps.jobMs ? { jobMs: this.deps.jobMs } : {}) };
  }

  /** Connectors paused by an earlier auth failure stay stopped until doctor or an answer resumes them. */
  async loadPaused(): Promise<void> {
    const jobs = await this.deps.quiver.listJobs();
    for (const name of Object.keys(LIMITS) as ConnectorName[]) {
      const j = jobs.find((x) => x.job === connectorJob(name) && x.paused);
      if (j) this.stopped.set(name, `paused: ${j.paused_reason ?? `auth ${name}`}`);
    }
  }

  async run(answeredInOrder: Decision[]): Promise<void> {
    // Reruns are long work: they go first, so a short item never takes the start of the cycle from one.
    const isRerun = (d: Decision) => planFor(d).kind === "rerun";
    const answered = [...answeredInOrder.filter(isRerun), ...answeredInOrder.filter((d) => !isRerun(d))];
    for (const [i, d] of answered.entries()) {
      const plan = planFor(d);
      if (plan.kind === "rerun") {
        // A rerun is long work. It runs whenever its own time fits what is left (its deadline
        // stops it cleanly), and otherwise waits. A person's answer is never closed on an estimate.
        const attempt = attemptMs(plan, this.estimates());
        const job = this.deps.jobFor?.(plan.skill);
        if (this.hopeless(attempt, job !== undefined)) {
          await this.never(d, job!);
          continue;
        }
        if (this.workRemainingMs() < attempt) {
          if (this.deps.hostLimit && job === undefined && attempt > (this.deps.hostLimit.sec - HOST_RESERVE_SEC) * 1000) await this.doubt(d, plan.skill);
          else {
            if (job !== undefined) await this.skipped(d, job);
            this.leave([d], "deadline: the rerun's timeout does not fit in the time left before the host's limit");
          }
          continue;
        }
        if (!(await this.item(d, plan))) {
          // The spend cap stops what needs a model, not the short items: leave the reruns still
          // to come and carry on. Anything else that needs a model meets the cap itself.
          this.leave(answered.slice(i).filter(isRerun), this.summary.stopped ?? "stopped");
          answered.splice(i + 1, answered.length, ...answered.slice(i + 1).filter((x) => !isRerun(x)));
        }
        continue;
      }
      if (this.remainingMs() < worstCaseMs(plan, this.estimates())) {
        this.leave(answered.slice(i), "deadline: the next decision's worst case does not fit in the lock time left");
        return;
      }
      const go = await this.item(d, plan);
      if (!go) {
        this.leave(answered.slice(i), this.summary.stopped ?? "stopped");
        return;
      }
    }
  }

  /**
   * Whether a known job's own time is more than the host's limit less the reserve, so no cycle
   * can ever hold it and it can never be rerun from carry-out. Without a host limit, or a job to read it from, nothing is hopeless.
   * Even then the decision is only said so on and left: an estimate never closes it.
   */
  private hopeless(ownMs: number, known: boolean): boolean {
    const host = this.deps.hostLimit;
    return host !== undefined && known && ownMs > (host.sec - HOST_RESERVE_SEC) * 1000;
  }

  private agentKey: Promise<boolean> | undefined;

  /** The run-state source holding what carry-out already said on a decision it won't run. */
  private refuseSource(id: string): string {
    return `refuse:decision-${id.toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}`.slice(0, 128);
  }

  /**
   * Says `message` on the decision once (agent keys only: from a person's key Quiver takes a
   * comment as their answer). A seen marker keeps it to one, even when the next write fails.
   */
  private async sayOnce(d: Decision, key: string, message: string): Promise<void> {
    const { quiver, log } = this.deps;
    this.agentKey ??= quiver.isAgentKey();
    if (!(await this.agentKey)) {
      log?.event("carryout.comment_skipped", { decision_id: d.id, reason: "not an agent key", body: message }, "warn");
      return;
    }
    const source = this.refuseSource(d.id);
    try {
      if ((await quiver.lastSeen(source, [key])).seen.includes(key)) return;
    } catch (err) {
      // Without the record it could be said twice: say nothing now.
      log?.event("carryout.comment_skipped", { decision_id: d.id, reason: `run state unreadable: ${errorMessage(err)}`, body: message }, "warn");
      return;
    }
    try {
      await quiver.commentDecision(d.id, message);
    } catch (err) {
      log?.event("carryout.comment_failed", { decision_id: d.id, error: errorMessage(err) }, "warn");
      return;
    }
    await quiver.markSeen(source, [key]).catch((err: unknown) => log?.event("carryout.mark_failed", { decision_id: d.id, error: errorMessage(err) }, "warn"));
  }

  /** A rerun that can never run from carry-out: said once, then left answered. */
  private async never(d: Decision, job: string): Promise<void> {
    const message = neverFitsMessage(job, this.deps.hostLimit!);
    await this.sayOnce(d, "never", message);
    this.deps.log?.event("carryout.never_fits", { decision_id: d.id, job, reason: message }, "warn");
    this.leave([d], "deadline: the rerun's timeout is longer than any cycle");
  }

  /**
   * A rerun skipped for lack of time is counted (a seen marker per skip). The third skip (not necessarily in a row) says,
   * once, that it is waiting for a quieter cycle and how to run it by hand.
   */
  private async skipped(d: Decision, job: string): Promise<void> {
    const source = this.refuseSource(d.id);
    const keys = ["skip1", "skip2", "skip3"];
    let seen: string[];
    try {
      seen = (await this.deps.quiver.lastSeen(source, keys)).seen;
    } catch (err) {
      this.deps.log?.event("carryout.skip_count_failed", { decision_id: d.id, error: errorMessage(err) }, "warn");
      return;
    }
    const next = keys.find((k) => !seen.includes(k));
    if (!next) return;
    await this.deps.quiver.markSeen(source, [next]).catch((err: unknown) => this.deps.log?.event("carryout.mark_failed", { decision_id: d.id, error: errorMessage(err) }, "warn"));
    if (next === "skip3") await this.sayOnce(d, "waiting", `${job} is waiting for a quieter cycle: it was skipped for lack of time in 3 cycles. Run it by hand with npm run run -- ${job} --force.`);
  }

  /** A rerun of a skill no job here runs: its timeout is unknown, so it is left answered with one comment, never closed. */
  private async doubt(d: Decision, skill: string): Promise<void> {
    const host = this.deps.hostLimit!;
    await this.sayOnce(d, "unknown-job", `Carry-out can't tell whether ${skill} fits ${host.label}'s ${host.sec} s limit, because no job in this agent runs it. It stays answered. Add a job for it, or run the skill by hand.`);
    this.leave([d], "deadline: no job to read the rerun's timeout from");
  }

  private leave(rest: Decision[], reason: string): void {
    this.summary.left.push(...rest.map((d) => d.id));
    this.deps.log?.event("carryout.left", { count: rest.length, reason }, "warn");
  }

  private async used(connector: ConnectorName): Promise<number> {
    const cached = this.usage.get(connector);
    if (cached !== undefined) return cached;
    const limit = LIMITS[connector];
    const since = new Date(this.deps.now().getTime() - limit.windowMinutes * 60_000).toISOString();
    const done = await this.deps.quiver.listDecisions({ status: "done", since });
    const count = done.filter((x) => x.action?.params?.["connector"] === connector && Boolean(x.result_url)).length;
    this.usage.set(connector, count);
    return count;
  }

  private async fail(d: Decision, error: string): Promise<void> {
    const { quiver, log } = this.deps;
    this.summary.failed.push(d.id);
    log?.event("carryout.failed", { decision_id: d.id, error }, "error");
    await quiver.completeDecision({ id: d.id, error });
    const id = await quiver.createDecision({
      type: "answer",
      question: `Carrying out decision ${d.id} ("${d.question}") failed: ${error}. What should the agent do?`,
      reason: error,
      idempotency_key: `carryout:${d.id}:failure`,
      created_by: "artemis:carryout",
      ...(d.action ? { action: d.action } : {}),
    });
    this.summary.newDecisions.push(id);
  }

  private async complete(d: Decision, extra: { resultUrl?: string; note?: string } = {}): Promise<boolean> {
    const waited = waitNote(d, this.deps.now());
    const note = [extra.note, waited].filter(Boolean).join(" ") || undefined;
    const ok = await completeWithRetry(
      { id: d.id, ...(extra.resultUrl ? { resultUrl: extra.resultUrl } : {}), ...(note ? { note } : {}) },
      { quiver: this.deps.quiver, sleep: this.deps.sleep, log: this.deps.log, canWait: this.canWait(null) },
    );
    if (ok) this.results.delete(d.id);
    else {
      this.summary.unrecorded.push(d.id);
      this.deps.log?.event("carryout.unrecorded", { decision_id: d.id, ...(extra.resultUrl ? { result_url: extra.resultUrl } : {}) }, "error");
    }
    return ok;
  }

  /** Returns false when the cycle must stop. */
  private async item(d: Decision, plan: CarryPlan): Promise<boolean> {
    const span = this.deps.span ?? (async (_n, _a, fn) => fn());
    try {
      switch (plan.kind) {
        case "complete_no":
          if (await this.complete(d)) this.summary.declined.push(d.id);
          return true;
        case "invalid":
          await this.fail(d, plan.reason);
          return true;
        case "resume_job":
          await this.deps.quiver.resumeJob(plan.job);
          if (await this.complete(d)) this.summary.done.push(d.id);
          return true;
        case "rerun": {
          const res = await span("carryout.rerun", { "artemis.decision_id": d.id, "artemis.skill": plan.skill }, () => this.deps.rerunSkill(plan.skill, plan.inputs, d));
          if (await this.complete(d, res.resultUrl ? { resultUrl: res.resultUrl } : {})) this.summary.done.push(d.id);
          return true;
        }
        case "retry_job":
          await this.retryJobs(d, plan, span);
          return true;
        case "pause_job": {
          const jobs = await sharedJobs(this.deps.quiver, this.deps.log, d, plan.job);
          if (!jobs) {
            this.leave([d], "list_runs unreadable: can't tell which jobs failed this way");
            return true;
          }
          const why = `${plan.step ? `The ${stepLabel(plan.step)} step failed` : "A run failed"}; paused from Quiver's decision "${d.question}". Resume it when the cause is fixed.`.slice(0, 500);
          for (const job of jobs) await this.deps.quiver.pauseJob(job, why);
          if (await this.complete(d, { note: `Paused ${jobs.join(", ")}.` })) this.summary.done.push(d.id);
          return true;
        }
        case "report_bug": {
          if (!this.deps.reportBug) {
            await this.fail(d, "bug reporting is not available in this carry-out");
            return true;
          }
          const res = await span("carryout.report_bug", { "artemis.decision_id": d.id }, () => this.deps.reportBug!(plan.report));
          if (await this.complete(d, res.resultUrl ? { resultUrl: res.resultUrl } : {})) this.summary.done.push(d.id);
          return true;
        }
        case "outbound":
          await this.outbound(d, plan, span);
          return true;
      }
    } catch (err) {
      return this.onError(d, plan, err);
    }
  }

  /** Retry now: see retry.ts. Closes the decision only when every job has had its attempt. */
  private async retryJobs(d: Decision, plan: Extract<CarryPlan, { kind: "retry_job" }>, span: NonNullable<CarryoutDeps["span"]>): Promise<void> {
    if (!this.deps.runJob && !this.deps.dispatchJob) {
      await this.fail(d, "retrying a job is not available in this carry-out");
      return;
    }
    const outcome = await retryJobs(
      {
        quiver: this.deps.quiver,
        log: this.deps.log,
        now: this.deps.now,
        runJob: this.deps.runJob,
        dispatchJob: this.deps.dispatchJob,
        needMs: (job) => this.deps.jobMs?.(job) ?? DEFAULT_RERUN_MS,
        neverFits: (job) => (this.hopeless(this.deps.jobMs?.(job) ?? DEFAULT_RERUN_MS, this.deps.hasJob?.(job) ?? false) ? neverFitsMessage(job, this.deps.hostLimit!) : undefined),
        budgetMs: this.budgetMs,
        remainingMs: () => this.workRemainingMs(),
        span,
      },
      d,
      plan,
    );
    if (outcome.kind === "leave") {
      this.leave([d], outcome.reason);
      return;
    }
    const closed = await this.complete(d, outcome.note ? { note: outcome.note } : {});
    if (closed) (outcome.ranAny ? this.summary.done : this.summary.declined).push(d.id);
  }

  private async outbound(d: Decision, plan: Extract<CarryPlan, { kind: "outbound" }>, span: NonNullable<CarryoutDeps["span"]>): Promise<void> {
    const { quiver, outbound, log } = this.deps;
    const connector = plan.action.connector;
    const prior = this.results.get(d.id);
    if (prior) {
      // Carried out earlier; only the completion is missing.
      if (await this.complete(d, { resultUrl: prior.url })) this.summary.done.push(d.id);
      return;
    }
    const stop = this.stopped.get(connector);
    if (stop) {
      this.summary.deferred.push({ id: d.id, connector, reason: stop });
      return;
    }
    if (!outbound.configured(connector)) {
      await this.fail(d, `connector ${connector} is not configured in artemis.config.ts`);
      return;
    }
    const limit = LIMITS[connector];
    if ((await this.used(connector)) >= limit.max) {
      const reason = `${connector} ceiling of ${limit.max} ${limit.unit}s per ${limit.windowMinutes} min reached`;
      this.stopped.set(connector, reason);
      this.summary.deferred.push({ id: d.id, connector, reason });
      log?.event("carryout.deferred", { decision_id: d.id, connector, reason });
      return;
    }
    // Another cycle (or a person) may have carried it out since it was listed.
    const current = await quiver.getDecision(d.id);
    if (current.status !== "answered" || current.result_url) {
      log?.event("carryout.already_done", { decision_id: d.id, status: current.status });
      this.summary.done.push(d.id);
      return;
    }
    // Run state survives instances: a marker means the call already succeeded somewhere.
    let marked: string | null;
    try {
      marked = await this.recordedResult(d.id);
    } catch (err) {
      const reason = `run state unreadable: ${errorMessage(err)}`;
      this.summary.deferred.push({ id: d.id, connector, reason });
      log?.event("carryout.deferred", { decision_id: d.id, connector, reason }, "warn");
      return;
    }
    if (marked !== null) {
      log?.event("carryout.already_posted", { decision_id: d.id, result_url: marked });
      if (await this.complete(d, marked ? { resultUrl: marked } : {})) this.summary.done.push(d.id);
      return;
    }
    let result: OutboundResult;
    try {
      result = await span("carryout.action", { "artemis.decision_id": d.id, "artemis.connector": connector }, () =>
        withBackoff(() => outbound.execute(plan.action, { decisionId: d.id }), {
          sleep: this.deps.sleep,
          canWait: this.canWait(plan),
          onWait: (ms, attempt) => log?.event("carryout.backoff", { decision_id: d.id, connector, wait_ms: ms, attempt }, "warn"),
        }),
      );
    } catch (err) {
      if (!(err instanceof RateLimitStop)) throw err;
      this.stopped.set(connector, err.message);
      this.summary.deferred.push({ id: d.id, connector, reason: err.message });
      log?.event("carryout.deferred", { decision_id: d.id, connector, reason: err.message }, "warn");
      return;
    }
    // Record the result before anything else can fail, then close the decision.
    this.results.set(d.id, result);
    this.usage.set(connector, (this.usage.get(connector) ?? 0) + 1);
    log?.event("carryout.result", { decision_id: d.id, connector, result_id: result.id, result_url: result.url });
    await this.writeMarker(d.id, result);
    if (await this.complete(d, { resultUrl: result.url })) this.summary.done.push(d.id);
  }

  /** The result URL recorded for a decision, "" when a marker has no URL, null when none. */
  private async recordedResult(id: string): Promise<string | null> {
    const { lastKey } = await this.deps.quiver.lastSeen(outboundSource(id));
    const prefix = `decision:${id}:`;
    if (lastKey === null) return null;
    return lastKey.startsWith(prefix) ? lastKey.slice(prefix.length) : "";
  }

  private async writeMarker(id: string, result: OutboundResult): Promise<void> {
    const { quiver, log } = this.deps;
    const ok = await retryWrite(
      () => quiver.markSeen(outboundSource(id), [outboundMarker(id, result.url || result.id)]),
      { sleep: this.deps.sleep, log, canWait: this.canWait(null) },
      (attempt, err) => log?.event("carryout.marker_failed", { decision_id: id, attempt, error: errorMessage(err) }, "warn"),
    );
    if (!ok) log?.event("carryout.marker_unwritten", { decision_id: id, result_url: result.url }, "error");
  }

  private async onError(d: Decision, plan: CarryPlan, err: unknown): Promise<boolean> {
    const { log } = this.deps;
    const cause = rootCause(err);
    if (cause instanceof QuiverUnreachableError || (cause instanceof AuthError && cause.service === "quiver")) throw cause;
    if (cause instanceof SpendCapError) {
      await this.spendCap(cause);
      return false;
    }
    if (cause instanceof AuthError && plan.kind === "outbound") {
      await this.connectorAuth(d, plan.action.connector, cause);
      return true;
    }
    await this.fail(d, cause instanceof AuthError ? `auth ${cause.service}` : errorMessage(cause)).catch((e: unknown) =>
      log?.event("carryout.fail_record_failed", { decision_id: d.id, error: errorMessage(e) }, "error"),
    );
    return true;
  }

  private async spendCap(err: SpendCapError): Promise<void> {
    const day = this.deps.now().toISOString().slice(0, 10);
    this.summary.stopped = `spend cap: ${err.message}`;
    this.deps.log?.event("carryout.spend_cap", { scope: err.scope, cap_usd: err.capUsd, spent_usd: err.spentUsd }, "error");
    const id = await this.deps.quiver
      .createDecision({
        type: "answer",
        question: `Carry-out stopped at the ${err.scope} spend cap ($${err.capUsd.toFixed(2)}); answered decisions wait for the next cycle. Raise models.spend in artemis.config.ts, or leave it?`,
        reason: err.message,
        idempotency_key: `carryout:spend-cap:${day}`,
        created_by: "artemis:carryout",
        action: { skill: ACK_SKILL, params: {} },
      })
      .catch((e: unknown) => {
        this.deps.log?.event("carryout.spend_cap_decision_failed", { error: errorMessage(e) }, "error");
        return null;
      });
    if (id && !this.summary.newDecisions.includes(id)) this.summary.newDecisions.push(id);
  }

  private async connectorAuth(d: Decision, connector: ConnectorName, err: AuthError): Promise<void> {
    const { quiver, log } = this.deps;
    const reason = `auth ${connector}`;
    const job = connectorJob(connector);
    this.stopped.set(connector, reason);
    this.summary.deferred.push({ id: d.id, connector, reason });
    log?.event("carryout.connector_auth", { decision_id: d.id, connector, status: err.status ?? null }, "error");
    await quiver.pauseJob(job, reason);
    const id = await quiver.createDecision({
      type: "answer",
      question: `Carry-out paused ${connector}: ${connector} rejected the agent's credentials (${err.status ?? "auth"}). Approved ${connector} decisions stay answered. Fix the key and run artemis doctor (or answer this) to resume?`,
      reason,
      idempotency_key: `${job}:auth:${d.id}`,
      created_by: "artemis:carryout",
      action: { skill: RESUME_SKILL, params: { job, service: connector } },
    });
    this.summary.newDecisions.push(id);
  }
}

export async function runCarryout(deps: CarryoutDeps): Promise<CarryoutSummary> {
  const answered = (await deps.quiver.listDecisions({ status: "answered" })).sort((a, b) =>
    String(a.answered_at ?? a.created_at ?? "").localeCompare(String(b.answered_at ?? b.created_at ?? "")),
  );
  deps.log?.event("carryout.start", { answered: answered.length, deadline: deps.deadline?.toISOString() ?? null });
  const cycle = new Cycle(deps);
  await cycle.loadPaused();
  await cycle.run(answered);
  const s = cycle.summary;
  deps.log?.event("carryout.end", { done: s.done.length, declined: s.declined.length, failed: s.failed.length, deferred: s.deferred.length, left: s.left.length, unrecorded: s.unrecorded.length });
  return s;
}
