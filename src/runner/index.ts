// Job execution: the six steps of the spec's Runner, with lock and crash recovery and
// auth-failure handling. Quiver holds run state; the agent holds nothing between runs.
import { secretsOf, type ArtemisConfig } from "../config.ts";
import type { FetchLike } from "../connectors/http.ts";
import { AuthError, errorMessage, QuiverUnreachableError, RunRefusedError, SpendCapError, SpendUnavailableError } from "../errors.ts";
import { Gateway, type AdapterFactory } from "../gateway/index.ts";
import { createRedactor } from "../gateway/redact.ts";
import type { JobDefinition, PreResult } from "../job.ts";
import { formatRunNotification, postWebhook, shouldNotify } from "../notify/index.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { cadenceOf } from "../quiver/client.ts";
import { loadSkill, skillSourceFor, type Skill, type SkillSource } from "../skills/loader.ts";
import { startTelemetry, type Telemetry } from "../telemetry/index.ts";
import type { Sleep } from "../util/backoff.ts";
import type { LogSink } from "../telemetry/logger.ts";
import { buildFinding, type Finding } from "./finding.ts";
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
}

/** One failure, one decision. Auth failures also pause the job; it stays paused while the service fails. */
export async function handleFailure(opts: {
  quiver: QuiverClient;
  tel: Telemetry;
  job: JobDefinition;
  runId: string;
  stepName: string;
  err: unknown;
  /** The name Quiver keeps the run's lock and pause under (the skill when get_skill opened the run). */
  lockName?: string;
}): Promise<{ error: string; decisionId: string | null }> {
  const { quiver, tel, job, runId, stepName, err } = opts;
  const lockName = opts.lockName ?? job.name;
  const original = err instanceof StepError ? err.original : err;
  let error = errorMessage(original);
  let question = `${job.name} failed at ${stepName}: ${error}. What should the agent do?`;
  let action: { skill: string; params: Record<string, unknown> } = { skill: job.skill, params: { job: job.name } };
  if (original instanceof AuthError) {
    error = `auth ${original.service}`;
    question = `${job.name} is paused: ${original.service} rejected the agent's credentials (${original.status ?? "auth"}). Fix the key, run artemis doctor, then answer to resume?`;
    action = { skill: "artemis:resume-job", params: { job: lockName, service: original.service } };
  } else if (original instanceof SpendCapError) {
    question = `${job.name} stopped at the ${original.scope} spend cap ($${original.capUsd.toFixed(2)}). Raise the cap in artemis.config.ts or leave it?`;
  }
  tel.log.event("run.failed", { step: stepName, error }, "error");
  let decisionId: string | null = null;
  if (!(original instanceof AuthError && original.service === "quiver") && !(original instanceof QuiverUnreachableError)) {
    try {
      decisionId = await quiver.createDecision({
        type: "answer",
        question,
        reason: error,
        idempotency_key: `${runId}:failure`,
        created_by: `artemis:${job.skill}`,
        action,
      });
    } catch (e) {
      tel.log.event("failure.decision_failed", { error: errorMessage(e) }, "error");
    }
    if (original instanceof AuthError) {
      await quiver.pauseJob(lockName, error).catch((e: unknown) => tel.log.event("pause.failed", { error: errorMessage(e) }, "error"));
    }
  }
  return { error, decisionId };
}

export async function runJob(req: RunRequest, deps: RunDeps): Promise<RunOutcome> {
  const { config, quiver, job } = { ...deps, job: req.job };
  const now = deps.now ?? (() => new Date());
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

  // Step 1: get_skill (host runner) loads the skill and opens the run; run_started only when it
  // returned no run_id. Refusals and an expired lock are decided by Quiver.
  const skills = deps.skills ?? skillSourceFor(quiver, deps.env);
  let runId: string;
  let skill: Skill;
  let lockName = job.name;
  try {
    const started = await tel.span("step start", { "artemis.force": Boolean(req.force) }, () => openRun(skills, quiver, job, audience, Boolean(req.force)));
    for (const expiredRunId of started.expiredRunIds) {
      tel.log.event("lock.expired", { expired_run_id: expiredRunId }, "warn");
      await quiver
        .createDecision({
          type: "answer",
          question: `${job.name} run ${expiredRunId} stopped before it finished (lock expired; host timeout, killed process or a deploy during the run). A fresh run starts now. Anything to change?`,
          reason: "failed: lock expired",
          idempotency_key: `${expiredRunId}:lock-expired`,
          created_by: `artemis:${job.skill}`,
          action: { skill: job.skill, params: { job: job.name } },
        })
        .catch((e: unknown) => tel.log.event("lock.decision_failed", { error: errorMessage(e) }, "error"));
    }
    if (started.status === "refused") {
      tel.log.event("run.refused", { reason: started.reason });
      await tel.end("done", { "artemis.refused": started.reason });
      return { status: "refused", runId: null, reason: started.reason, decisionIds: [], costUsd: 0 };
    }
    runId = started.runId;
    skill = started.skill;
    lockName = started.lockName;
  } catch (err) {
    tel.log.event("run.start_failed", { error: errorMessage(err) }, "error");
    await tel.end("failed");
    return { status: "failed", runId: null, reason: errorMessage(err), decisionIds: [], costUsd: 0 };
  }
  tel.setRunId(runId);
  // Nothing waits out a 429 past the run's lock (its timeout plus five minutes).
  const runDeadline = now().getTime() + (job.timeoutSec + LOCK_GRACE_SEC) * 1000;
  quiver.setWaitGuard((ms) => now().getTime() + ms < runDeadline);
  tel.log.event("run.started", { job: job.name, skill: job.skill, audience: audience ?? null, catalog_version: skill.catalogVersion, run_from: skill.runId ? "get_skill" : "run_started" });

  let daySpent = 0;
  let gateway: Gateway | undefined;
  try {
    // Fail closed: without today's spend the day cap cannot be enforced.
    daySpent = await quiver.spend("today");
  } catch (err) {
    const cause = err instanceof AuthError || err instanceof QuiverUnreachableError ? err : new SpendUnavailableError(errorMessage(err));
    return finishFailed(new StepError("start", cause));
  }
  const gw = new Gateway({
    config,
    daySpentUsd: daySpent,
    telemetry: tel,
    deadline: runDeadline,
    now: () => now().getTime(),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.adapterFactory ? { adapterFactory: deps.adapterFactory } : {}),
  });
  gateway = gw;

  async function finishFailed(err: unknown): Promise<RunOutcome> {
    const stepName = err instanceof StepError ? err.step : "agent";
    const { error, decisionId } = await handleFailure({ quiver, tel, job, runId, stepName, err, lockName });
    const finding = buildFinding({
      headline: "0 outputs",
      line: `Failed at ${stepName}: ${error}.`,
      produced: decisionId ? [{ kind: "decision", id: decisionId }] : [],
      costUsd: gateway?.costUsd ?? 0,
      failedStep: stepName,
    });
    await deliver(finding, "failed");
    await quiver
      .runFinished({ runId, status: "failed", costUsd: finding.cost_usd, summary: finding, failedStep: stepName, error, decisionsCreated: decisionId ? 1 : 0 })
      .catch((e: unknown) => tel.log.event("run_finished.failed", { error: errorMessage(e) }, "error"));
    await tel.end("failed", { "artemis.failed_step": stepName });
    return { status: "failed", runId, reason: error, finding, decisionIds: decisionId ? [decisionId] : [], costUsd: finding.cost_usd };
  }

  async function deliver(finding: Finding, status: "done" | "failed"): Promise<void> {
    if (!shouldNotify(status, finding)) return;
    const ok = await postWebhook(config.notify.webhook, formatRunNotification(job.name, status, finding), deps.fetch, config.http.timeoutMs);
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
      const finding = buildFinding({ headline: "0 new", line: `${job.skill}: nothing new (${skip}).`, costUsd: 0 });
      await quiver.runFinished({ runId, status: "done", costUsd: 0, summary: finding, decisionsCreated: 0 });
      await tel.end("done", { "artemis.skipped": skip });
      return { status: "done", runId, finding, decisionIds: [], costUsd: 0 };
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
      },
      { config, quiver, gateway: gw, telemetry: tel, now, skills, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
    );

    // Dedupe keys are written only after the step that used them succeeded.
    for (const seen of markSeen ?? []) await step("finish", tel, {}, () => quiver.markSeen(seen.source, seen.keys));

    const finding = result.finish.nothing_new
      ? buildFinding({ headline: "0 new", line: result.finish.line || `${job.skill}: nothing new.`, costUsd: gw.costUsd })
      : buildFinding({
          headline: result.finish.headline,
          line: result.finish.line,
          noted: result.noted,
          produced: result.produced,
          costUsd: gw.costUsd,
        });
    await deliver(finding, "done");
    await step("finish", tel, {}, () =>
      quiver.runFinished({ runId, status: "done", costUsd: gw.costUsd, summary: finding, decisionsCreated: result.decisionIds.length }),
    );
    await tel.end("done", { "artemis.cost_usd": gw.costUsd, "artemis.decisions": result.decisionIds.length });
    return { status: "done", runId, finding, decisionIds: result.decisionIds, costUsd: gw.costUsd };
  } catch (err) {
    return finishFailed(err);
  }
}

type Opened =
  | { status: "started"; runId: string; expiredRunIds: string[]; skill: Skill; lockName: string }
  | { status: "refused"; reason: string; expiredRunIds: string[] };

/**
 * Loads the job's skill with get_skill(host: "runner"), which opens the run and returns its
 * run_id. When it returns none (a local catalog, or a server that opens no run for the skill)
 * the runner falls back to run_started under the job's name.
 */
async function openRun(skills: SkillSource, quiver: QuiverClient, job: JobDefinition, audience: string | undefined, force: boolean): Promise<Opened> {
  let skill: Skill;
  try {
    skill = await loadSkill(skills, job.skill, { host: "runner", ...(audience ? { audience } : {}) });
  } catch (err) {
    if (err instanceof RunRefusedError) return { status: "refused", reason: err.message, expiredRunIds: [] };
    throw err;
  }
  if (skill.runId) return { status: "started", runId: skill.runId, expiredRunIds: [], skill, lockName: job.skill };
  const started = await quiver.runStarted(job.name, job.timeoutSec, force, cadenceOf(job.schedule));
  return started.status === "refused" ? started : { ...started, skill, lockName: job.name };
}
