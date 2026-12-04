// Job execution: the six steps of the spec's Runner, with lock and crash recovery and
// auth-failure handling. Quiver holds run state; the agent holds nothing between runs.
import { FINAL_WRITE_SEC, hostFunctionLimit, KILL_MARGIN_SEC } from "../hosts/function-limit.ts";
import { flushBeforeFinish, type FlushedBugs } from "../bugs/flush.ts";
import { BugReporter, type BugOverrides } from "../bugs/reporter.ts";
import { secretsOf, type ArtemisConfig } from "../config.ts";
import type { FetchLike } from "../connectors/http.ts";
import { AuthError, errorMessage, HostDeadlineError, QuiverUnreachableError, SKILLS_UNAVAILABLE, SkillLoadError, SkillsUnavailableError, SpendCapError, SpendUnavailableError } from "../errors.ts";
import { Gateway, type AdapterFactory, type UsageEntry } from "../gateway/index.ts";
import { createRedactor } from "../gateway/redact.ts";
import type { JobDefinition, PreResult } from "../job.ts";
import { formatRunNotification, postWebhook, shouldNotify } from "../notify/index.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { cadenceOf } from "../quiver/client.ts";
import { loadSkill, skillSourceFor, type Skill, type SkillSource } from "../skills/loader.ts";
import { startTelemetry, type Telemetry } from "../telemetry/index.ts";
import type { Sleep } from "../util/backoff.ts";
import type { LogSink } from "../telemetry/logger.ts";
import { RunDeadline } from "./deadline.ts";
import { raiseFailureDecision, stepLabel, shortError, type FailureReplay } from "./failure.ts";
import { buildFinding, withHeldBackNote, type Finding, type Produced } from "./finding.ts";
import { RunLedger } from "./produced.ts";
import { runSkill, step, StepError } from "./skill.ts";

export interface RunDeps {
  config: ArtemisConfig;
  quiver: QuiverClient;
  /** Where skills load from; defaults to Quiver's get_skill (or ARTEMIS_SKILLS_DIR). */
  skills?: SkillSource;
  adapterFactory?: AdapterFactory;
  fetch?: FetchLike;
  now?: () => Date;
  sink?: LogSink;
  env?: NodeJS.ProcessEnv;
  /** Waits between 429 retries (tests pass a no-op). */
  sleep?: Sleep;
  /** Bug report store, output and home folder (tests). */
  bugs?: BugOverrides;
  /** Spend made today that Quiver has not recorded yet (a carry-out cycle running this job). */
  extraDaySpendUsd?: number;
  /** When the host's invocation started, if before this run (carry-out running a job inline); the host's limit counts from it. */
  invocationStartedAt?: number;
}

/** Quiver's lock runs five minutes past a run's timeout. */
const LOCK_GRACE_SEC = 300;

export interface RunRequest {
  job: JobDefinition;
  force?: boolean;
  audience?: string;
  inputs?: Record<string, unknown>;
}

export interface RunOutcome {
  status: "done" | "failed" | "refused";
  runId: string | null;
  reason?: string;
  finding?: Finding;
  decisionIds: string[];
  costUsd: number;
  /** Model usage by (provider, model, tier). */
  usage: UsageEntry[];
  /** The run stopped at a spend cap. */
  spendCap?: boolean;
}

/**
 * One failure, one decision. Auth failures also pause the job; it stays paused while the service
 * fails. Any other failure (but a spend cap) raises a Retry / Pause / Dismiss decision that
 * repeats of the same failure on the same day share.
 */
export async function handleFailure(opts: {
  quiver: QuiverClient;
  tel: Telemetry;
  job: JobDefinition;
  runId: string;
  stepName: string;
  err: unknown;
  now?: Date;
  /** What a retry needs to run this job the same way: its trigger's inputs, an audience override. */
  replay?: FailureReplay;
}): Promise<{ error: string; decisionId: string | null }> {
  const { quiver, tel, job, runId, stepName, err } = opts;
  const original = err instanceof StepError ? err.original : err;
  let error = errorMessage(original);
  let question: string | null = null;
  let action: { skill: string; params: Record<string, unknown> } = { skill: job.skill, params: { job: job.name } };
  if (original instanceof AuthError) {
    error = `auth ${original.service}`;
    question = `${job.name} is paused: ${original.service} rejected the agent's credentials (${original.status ?? "auth"}). Fix the key, run artemis doctor, then answer to resume?`;
    action = { skill: "artemis:resume-job", params: { job: job.name, service: original.service } };
  } else if (original instanceof SpendCapError) {
    question = `${job.name} stopped at the ${original.scope} spend cap ($${original.capUsd.toFixed(2)}). Raise the cap in artemis.config.ts or leave it?`;
  }
  tel.log.event("run.failed", { step: stepName, error }, "error");
  let decisionId: string | null = null;
  if (!(original instanceof AuthError && original.service === "quiver") && !(original instanceof QuiverUnreachableError)) {
    try {
      decisionId = question
        ? await quiver.createDecision({
            type: "answer",
            question,
            reason: error,
            idempotency_key: `${runId}:failure`,
            created_by: `artemis:${job.skill}`,
            action,
          })
        : await raiseFailureDecision({ quiver, log: tel.log, job, runId, stepName, err: original, error, now: opts.now ?? new Date(), ...(opts.replay ? { replay: opts.replay } : {}) });
    } catch (e) {
      tel.log.event("failure.decision_failed", { error: errorMessage(e) }, "error");
    }
    if (original instanceof AuthError) {
      await quiver.pauseJob(job.name, error).catch((e: unknown) => tel.log.event("pause.failed", { error: errorMessage(e) }, "error"));
    }
  }
  return { error, decisionId };
}

export async function runJob(req: RunRequest, deps: RunDeps): Promise<RunOutcome> {
  const { config, quiver, job } = { ...deps, job: req.job };
  const now = deps.now ?? (() => new Date());
  const startedAt = now().getTime();
  const redact = createRedactor(secretsOf(config));
  const tel = startTelemetry({
    config,
    job: job.name,
    runId: `local-${now().getTime()}`,
    redact,
    ...(deps.sink ? { sink: deps.sink } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    now: now(),
  });
  const audience = req.audience ?? job.audience;
  const bugs = new BugReporter({ config, quiver, log: () => tel.log, now, ...deps.bugs });
  const unwatch = bugs.watch(quiver, { job: job.name, skill: job.skill });
  // Quiver calls may wait out a 429 while this says so; set to the run's deadline once it starts.
  let waitGuard: (ms: number) => boolean = () => true;
  // When the run must have ended (set once it starts); the pre-finish flush keeps clear of its last 30 s.
  let deadlineAt: number | undefined;
  /** Reports what the run captured so far, before the run's final write (see flushBeforeFinish). */
  const flushBugs = (): Promise<FlushedBugs> =>
    flushBeforeFinish({ bugs, quiver, waitGuard, log: tel.log, ...(deadlineAt !== undefined ? { timeLeftMs: deadlineAt - now().getTime() } : {}), ...(deps.bugs?.flushBudgetMs !== undefined ? { budgetMs: deps.bugs.flushBudgetMs } : {}) });
  const decisionsOf = (ids: readonly string[]): Produced[] => ids.map((id) => ({ kind: "decision", id }));
  // Every exit reports what the run captured (anything left), then closes telemetry.
  const end = async (status: "done" | "failed", attributes?: Parameters<Telemetry["end"]>[1]): Promise<void> => {
    unwatch();
    await bugs.flush();
    quiver.setCallLimit(undefined);
    await tel.end(status, attributes);
  };

  // Step 1: get_skill (host runner) loads the skill and opens the run; run_started only when it
  // returned no run_id. Refusals and an expired lock are decided by Quiver.
  const skills = deps.skills ?? skillSourceFor(quiver, deps.env);
  let runId: string;
  let skill: Skill;
  try {
    const started = await tel.span("step start", { "artemis.force": Boolean(req.force) }, () => openRun(skills, quiver, job, audience, Boolean(req.force)));
    await raiseExpiredRuns(quiver, tel.log, started.expiredRunIds, job.name, job.skill);
    if (started.status === "refused") {
      tel.log.event("run.refused", { reason: started.reason, run_from: started.from });
      bugs.capture({ source: "refusal", reason: started.reason, tool: started.from, job: job.name, skill: job.skill });
      await end("done", { "artemis.refused": started.reason });
      return { status: "refused", runId: null, reason: started.reason, decisionIds: [], costUsd: 0, usage: [] };
    }
    runId = started.runId;
    skill = started.skill;
  } catch (err) {
    bugs.capture({ source: "run_failed", step: "start", error: err, job: job.name, skill: job.skill });
    return startFailed(err, { quiver, tel, job, now: now(), end });
  }
  tel.setRunId(runId);
  bugs.setCatalogVersion(skill.catalogVersion);
  // Nothing waits out a 429 past the run's lock (its timeout plus five minutes).
  const runDeadline = now().getTime() + (job.timeoutSec + LOCK_GRACE_SEC) * 1000;
  // The run's end must fit in its timeout, and in the host's function limit where the host
  // stops the function outright (Vercel, Netlify): the lock's five extra minutes do not help there.
  const host = hostFunctionLimit(config);
  const invocationStartedAt = deps.invocationStartedAt ?? startedAt;
  deadlineAt = Math.min(startedAt + job.timeoutSec * 1000, host ? invocationStartedAt + host.sec * 1000 : Number.POSITIVE_INFINITY);
  // The run's one deadline for its work: counted from when the invocation started, and kept the
  // host's reserve short of the limit, so the end (bug flush, run_finished) still fits.
  const deadline = new RunDeadline({ startedAt, invocationStartedAt, timeoutSec: job.timeoutSec, ...(host ? { host } : {}), now: () => now().getTime() });
  // Where the host kills the function, nothing waits past it (less a small margin) either: a
  // Quiver 429 wait must not push the final write beyond the kill.
  const killAt = host ? invocationStartedAt + host.sec * 1000 : undefined;
  const waitLimit = killAt === undefined ? runDeadline : Math.min(runDeadline, killAt - KILL_MARGIN_SEC * 1000);
  waitGuard = (ms) => now().getTime() + ms < waitLimit;
  quiver.setWaitGuard(waitGuard);
  // Time for optional work (the failure decision, bug reports, the webhook): what is left before
  // the kill less what run_finished needs. Every Quiver call is held to it; run_finished only to the kill.
  const optionalMs = (): number => (killAt === undefined ? Number.POSITIVE_INFINITY : killAt - now().getTime() - FINAL_WRITE_SEC * 1000);
  const lastWriteMs = (): number => (killAt === undefined ? Number.POSITIVE_INFINITY : killAt - now().getTime() - KILL_MARGIN_SEC * 1000);
  const holdToTime = (limit: () => number): void => quiver.setCallLimit(killAt === undefined ? undefined : limit);
  holdToTime(optionalMs);
  tel.log.event("run.started", { job: job.name, skill: job.skill, audience: audience ?? null, catalog_version: skill.catalogVersion, run_from: runFromOf(skill) });

  let daySpent = 0;
  let gateway: Gateway | undefined;
  // What the run saves, recorded as it is saved, so a failure still reports it.
  const ledger = new RunLedger();
  try {
    // Fail closed: without today's spend the day cap cannot be enforced.
    daySpent = (await quiver.spend("today")) + (deps.extraDaySpendUsd ?? 0);
  } catch (err) {
    const cause = err instanceof AuthError || err instanceof QuiverUnreachableError ? err : new SpendUnavailableError(errorMessage(err));
    return finishFailed(new StepError("start", cause));
  }
  const gw = new Gateway({
    config,
    daySpentUsd: daySpent,
    telemetry: tel,
    deadline: waitLimit,
    ...(deadline.hostLimited ? { callLimit: deadline } : {}),
    now: () => now().getTime(),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.adapterFactory ? { adapterFactory: deps.adapterFactory } : {}),
  });
  gateway = gw;

  async function finishFailed(err: unknown): Promise<RunOutcome> {
    const stepName = err instanceof StepError ? err.step : "agent";
    bugs.capture({ source: "run_failed", step: stepName, error: err, job: job.name, skill: job.skill });
    const bugOut = await flushBugs();
    const replay: FailureReplay = { ...(req.inputs && Object.keys(req.inputs).length > 0 ? { inputs: req.inputs } : {}), ...(req.audience ? { audience: req.audience } : {}) };
    const { error, decisionId } = await handleFailure({ quiver, tel, job, runId, stepName, err, now: now(), replay });
    const usage = gateway?.usage ?? [];
    const decisionIds = [...(decisionId ? [decisionId] : []), ...bugOut.asked];
    const original = err instanceof StepError ? err.original : err;
    const failed = failedFinding({ ledger, stepName, error, decisionId, costUsd: gateway?.costUsd ?? 0, usage, ranOutOfTime: original instanceof HostDeadlineError });
    const finding = withHeldBackNote({ ...failed, produced: [...failed.produced, ...decisionsOf(bugOut.asked)] }, bugOut.held);
    await deliver(finding, "failed");
    holdToTime(lastWriteMs);
    await quiver
      .runFinished({ runId, status: "failed", costUsd: finding.cost_usd, summary: finding, failedStep: stepName, error, decisionsCreated: decisionIds.length, usage })
      .catch((e: unknown) => tel.log.event("run_finished.failed", { error: errorMessage(e) }, "error"));
    await end("failed", { "artemis.failed_step": stepName });
    return { status: "failed", runId, reason: error, finding, decisionIds, costUsd: finding.cost_usd, usage, ...(original instanceof SpendCapError ? { spendCap: true } : {}) };
  }

  async function deliver(finding: Finding, status: "done" | "failed"): Promise<void> {
    if (!shouldNotify(status, finding)) return;
    // The webhook is optional: it gets what is left before the last write, never the full timeout.
    const timeoutMs = Math.min(config.http.timeoutMs, optionalMs());
    if (timeoutMs <= 0) return;
    const ok = await postWebhook(config.notify.webhook, formatRunNotification(job.name, status, finding), deps.fetch, timeoutMs);
    if (ok) finding.delivered.push("webhook");
  }

  try {
    const pre: PreResult = job.pre
      ? await step("pre", tel, {}, async () => job.pre!({ now: now(), timezone: config.timezone, config, audience, inputs: req.inputs ?? {}, quiver }))
      : {};
    const { skip, markSeen, ...facts } = pre;
    if (skip) {
      // A skipped run can still record a baseline (first poll of a repo).
      for (const seen of markSeen ?? []) await step("finish", tel, {}, () => quiver.markSeen(seen.source, seen.keys));
      const finding = buildFinding({ headline: "0 new", line: `${job.skill}: nothing new (${skip}).`, costUsd: 0, usage: [] });
      holdToTime(lastWriteMs);
      await quiver.runFinished({ runId, status: "done", costUsd: 0, summary: finding, decisionsCreated: 0, usage: [] });
      await end("done", { "artemis.skipped": skip });
      return { status: "done", runId, finding, decisionIds: [], costUsd: 0, usage: [] };
    }

    const result = await runSkill(
      {
        skill,
        jobName: job.name,
        runId,
        scopes: job.tools,
        audience,
        facts,
        inputs: req.inputs ?? {},
        timeoutSec: job.timeoutSec,
        deadline,
      },
      { config, quiver, gateway: gw, telemetry: tel, now, skills, ledger, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
    );

    // Dedupe keys are written only after the step that used them succeeded.
    for (const seen of markSeen ?? []) await step("finish", tel, {}, () => quiver.markSeen(seen.source, seen.keys));

    // A bug decision this run raised is in its finding, so the webhook tells the operator.
    const bugOut = await flushBugs();
    const decisionIds = [...result.decisionIds, ...bugOut.asked];
    const usage = gw.usage;
    const finding = withHeldBackNote(
      result.finish.nothing_new
        ? buildFinding({ headline: "0 new", line: result.finish.line || `${job.skill}: nothing new.`, noted: result.noted, produced: decisionsOf(bugOut.asked), costUsd: gw.costUsd, usage })
        : buildFinding({
            headline: result.finish.headline,
            line: result.finish.line,
            noted: result.noted,
            produced: [...result.produced, ...decisionsOf(bugOut.asked)],
            costUsd: gw.costUsd,
            usage,
          }),
      bugOut.held,
    );
    await deliver(finding, "done");
    holdToTime(lastWriteMs);
    await step("finish", tel, {}, () =>
      quiver.runFinished({ runId, status: "done", costUsd: gw.costUsd, summary: finding, decisionsCreated: decisionIds.length, usage }),
    );
    await end("done", { "artemis.cost_usd": gw.costUsd, "artemis.decisions": decisionIds.length });
    return { status: "done", runId, finding, decisionIds, costUsd: gw.costUsd, usage };
  } catch (err) {
    return finishFailed(err);
  }
}

/**
 * A failed run's finding: everything it saved before the failure (drafts, decisions), then its
 * failure decision. A saved draft gets a note, so nobody takes it for a finished result.
 */
export function failedFinding(p: { ledger: RunLedger; stepName: string; error: string; decisionId: string | null; costUsd: number; usage: UsageEntry[]; ranOutOfTime?: boolean }): Finding {
  const saved = p.ledger.list();
  const label = `the ${stepLabel(p.stepName)} step`;
  for (const d of p.ledger.drafts()) {
    const name = d.title ? `"${d.title}"` : `${d.kind} ${d.id ?? d.url}`;
    p.ledger.note(`Saved ${name}, then the run failed at ${label}. Check it in Quiver before you use it.`);
  }
  const produced = [...saved, ...(p.decisionId && !saved.some((x) => x.id === p.decisionId) ? [{ kind: "decision" as const, id: p.decisionId }] : [])];
  return buildFinding({
    headline: saved.length > 0 ? `${saved.length} saved, then failed at ${label}` : "0 outputs",
    // A run that ran out of time already says where, in the sentence it stopped with.
    line: p.ranOutOfTime ? shortError(p.error) : `Failed at ${label}: ${shortError(p.error)}.`,
    noted: p.ledger.notes(),
    produced,
    costUsd: p.costUsd,
    failedStep: p.stepName,
    usage: p.usage,
  });
}

type Opened =
  | { status: "started"; runId: string; expiredRunIds: string[]; skill: Skill; from: RunFrom }
  | { status: "refused"; reason: string; expiredRunIds: string[]; from: RunFrom };

type RunFrom = "get_skill" | "run_started";

function runFromOf(skill: Skill): RunFrom {
  return skill.runId ? "get_skill" : "run_started";
}

/**
 * Loads the job's skill with get_skill(host: "runner"), which opens the run under the job's
 * name with its timeout, schedule and force, and returns its run_id (or refused { reason }) and
 * any expired run ids. When it opens no run and refuses nothing (a local catalog), the runner
 * falls back to run_started.
 */
async function openRun(skills: SkillSource, quiver: QuiverClient, job: JobDefinition, audience: string | undefined, force: boolean): Promise<Opened> {
  const schedule = cadenceOf(job.schedule);
  const skill = await loadSkill(skills, job.skill, { host: "runner", job: job.name, timeoutSec: job.timeoutSec, schedule, force, ...(audience ? { audience } : {}) });
  if (skill.refused) return { status: "refused", reason: skill.refused, expiredRunIds: skill.expiredRunIds, from: "get_skill" };
  if (skill.runId) return { status: "started", runId: skill.runId, expiredRunIds: skill.expiredRunIds, skill, from: "get_skill" };
  const started = await quiver.runStarted(job.name, job.timeoutSec, force, schedule);
  return started.status === "refused" ? { ...started, from: "run_started" } : { ...started, skill, from: "run_started" };
}

/** One answer decision per run whose lock expired before it finished. */
export async function raiseExpiredRuns(quiver: QuiverClient, log: Telemetry["log"], expiredRunIds: readonly string[], jobName: string, skillName: string): Promise<void> {
  for (const expiredRunId of expiredRunIds) {
    log.event("lock.expired", { expired_run_id: expiredRunId }, "warn");
    await quiver
      .createDecision({
        type: "answer",
        question: `${jobName} run ${expiredRunId} stopped before it finished (lock expired; host timeout, killed process or a deploy during the run). A fresh run starts now. Anything to change?`,
        reason: "failed: lock expired",
        idempotency_key: `${expiredRunId}:lock-expired`,
        created_by: `artemis:${skillName}`,
        action: { skill: skillName, params: { job: jobName } },
      })
      .catch((e: unknown) => log.event("lock.decision_failed", { error: errorMessage(e) }, "error"));
  }
}

/**
 * Step 1 failed. A Quiver without the skill tools gets one answer decision and the job pauses,
 * like an auth failure. A load that failed after get_skill opened a run closes that run failed.
 */
async function startFailed(err: unknown, ctx: { quiver: QuiverClient; tel: Telemetry; job: JobDefinition; now: Date; end: (status: "failed") => Promise<void> }): Promise<RunOutcome> {
  const { quiver, tel, job } = ctx;
  const error = errorMessage(err);
  tel.log.event("run.start_failed", { error }, "error");
  if (err instanceof SkillsUnavailableError) {
    const decisionId = await quiver
      .createDecision({
        type: "answer",
        question: SKILLS_UNAVAILABLE,
        reason: SKILLS_UNAVAILABLE,
        // Daily key: Quiver returns the existing decision for a repeated key whatever its status,
        // so a second loss of the skill tools on a later day must raise a new one.
        idempotency_key: `${job.name}:skills-unavailable:${ctx.now.toISOString().slice(0, 10)}`,
        created_by: `artemis:${job.skill}`,
        action: { skill: "artemis:resume-job", params: { job: job.name, service: "skills" } },
      })
      .catch((e: unknown) => {
        tel.log.event("failure.decision_failed", { error: errorMessage(e) }, "error");
        return null;
      });
    await quiver.pauseJob(job.name, `skills unavailable: ${SKILLS_UNAVAILABLE}`).catch((e: unknown) => tel.log.event("pause.failed", { error: errorMessage(e) }, "error"));
    await ctx.end("failed");
    return { status: "failed", runId: null, reason: SKILLS_UNAVAILABLE, decisionIds: decisionId ? [decisionId] : [], costUsd: 0, usage: [] };
  }
  const runId = err instanceof SkillLoadError ? err.runId : null;
  if (runId) await closeFailedLoad(quiver, tel.log, runId, error);
  await ctx.end("failed");
  return { status: "failed", runId, reason: error, decisionIds: [], costUsd: 0, usage: [] };
}

/** Closes a run get_skill opened when loading the skill failed afterwards, so it never stays locked. */
export async function closeFailedLoad(quiver: QuiverClient, log: Telemetry["log"], runId: string, error: string): Promise<void> {
  const finding = buildFinding({ headline: "0 outputs", line: `Failed at start: ${error}.`, costUsd: 0, failedStep: "start" });
  await quiver
    .runFinished({ runId, status: "failed", costUsd: 0, summary: finding, failedStep: "start", error })
    .catch((e: unknown) => log.event("run_finished.failed", { error: errorMessage(e) }, "error"));
}
