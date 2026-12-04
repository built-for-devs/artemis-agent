// Wiring shared by the CLI and every host entry point: connect to Quiver, run a job,
// run a carry-out cycle, handle the deploy webhook.
import { flushBeforeFinish } from "./bugs/flush.ts";
import { BugReporter, type BugOverrides } from "./bugs/reporter.ts";
import { runCarryout, type CarryoutSummary } from "./carryout/index.ts";
import { realSleep, type Sleep } from "./carryout/backoff.ts";
import { carryoutTimeoutSec } from "./carryout/interval.ts";
import type { DispatchJob, Replay } from "./carryout/retry.ts";
import { ACK_SKILL } from "./carryout/route.ts";
import { secretsOf, type ArtemisConfig } from "./config.ts";
import { Outbound, type GovernanceCheck, type OutboundResult } from "./connectors/index.ts";
import type { FetchLike } from "./connectors/http.ts";
import { ConfigError, errorMessage, SkillLoadError } from "./errors.ts";
import { Gateway, type AdapterFactory } from "./gateway/index.ts";
import { createRedactor } from "./gateway/redact.ts";
import type { JobDefinition } from "./job.ts";
import { isPlaceholderSecret } from "./hosts/vercel/cron-secret.ts";
import { CRON_PATH } from "./hosts/vercel/install.ts";
import { jobsDirFor, loadJobs } from "./jobs.ts";
import { formatRunNotification, postWebhook } from "./notify/index.ts";
import { QuiverClient } from "./quiver/client.ts";
import { buildFinding, withHeldBackNote, type Finding } from "./runner/finding.ts";
import { RUN_FAILURE_SKILL } from "./runner/failure.ts";
import { FINAL_WRITE_SEC, hostFunctionLimit, KILL_MARGIN_SEC } from "./hosts/function-limit.ts";
import { RunDeadline } from "./runner/deadline.ts";
import { closeFailedLoad, raiseExpiredRuns, runJob, type RunOutcome } from "./runner/index.ts";
import { runSkill } from "./runner/skill.ts";
import { loadSkill, skillSourceFor, type Skill, type SkillSource } from "./skills/loader.ts";
import { startTelemetry } from "./telemetry/index.ts";
import type { LogSink } from "./telemetry/logger.ts";
import { acceptDeployWebhook, processDeployEvent, type DeployEvent, type WebhookResult } from "./triggers/webhook.ts";

export interface RuntimeDeps {
  quiver?: QuiverClient;
  /** Where skills load from; defaults to Quiver's get_skill (or ARTEMIS_SKILLS_DIR). */
  skills?: SkillSource;
  adapterFactory?: AdapterFactory;
  fetch?: FetchLike;
  governance?: GovernanceCheck;
  sleep?: Sleep;
  now?: () => Date;
  sink?: LogSink;
  jobs?: Map<string, JobDefinition>;
  env?: NodeJS.ProcessEnv;
  /** Connector results carried across cycles (defaults to one map per process). */
  results?: Map<string, OutboundResult>;
  /** Bug report store, output and home folder (tests). */
  bugs?: BugOverrides;
  /**
   * Epoch ms the host's invocation started, taken at the handler's entry. The host's function
   * limit counts from it, setup included. Defaults to the moment the runtime function is entered.
   */
  invocationStartedAt?: number;
}

export async function connectQuiver(config: ArtemisConfig, deps: RuntimeDeps = {}): Promise<QuiverClient> {
  return deps.quiver ?? QuiverClient.connect(config.quiver.url, config.quiver.key, config.http.timeoutMs);
}

function passDeps(deps: RuntimeDeps) {
  return {
    ...(deps.skills ? { skills: deps.skills } : {}),
    ...(deps.adapterFactory ? { adapterFactory: deps.adapterFactory } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.sink ? { sink: deps.sink } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.bugs ? { bugs: deps.bugs } : {}),
  };
}

export async function runNamedJob(
  config: ArtemisConfig,
  name: string,
  opts: { force?: boolean; audience?: string; inputs?: Record<string, unknown> } = {},
  deps: RuntimeDeps = {},
): Promise<RunOutcome> {
  const invocationStartedAt = deps.invocationStartedAt ?? (deps.now ?? (() => new Date()))().getTime();
  const jobs = deps.jobs ?? (await loadJobs(jobsDirFor(config)));
  const job = jobs.get(name);
  if (!job) throw new ConfigError(`no job named ${name}; jobs: ${[...jobs.keys()].join(", ")}`);
  const quiver = await connectQuiver(config, deps);
  try {
    return await runJob(
      {
        job,
        ...(opts.force ? { force: true } : {}),
        ...(opts.audience ? { audience: opts.audience } : {}),
        ...(opts.inputs ? { inputs: opts.inputs } : {}),
      },
      { config, quiver, ...passDeps(deps), invocationStartedAt },
    );
  } finally {
    if (!deps.quiver) await quiver.close();
  }
}

const CARRYOUT_JOB = "carryout";

/** The job name a carry-out rerun opens its run under: Quiver's job rule, lowercase slug of at most 64 characters. */
export function rerunSkillJobName(decisionId: string): string {
  const slug = decisionId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `carryout-rerun-${slug || "decision"}`.slice(0, 64).replace(/-+$/, "");
}

/** The production origin a retry is dispatched to: Vercel's own variable, else config vercel.url. */
function productionOrigin(config: ArtemisConfig, env: NodeJS.ProcessEnv): string | undefined {
  const host = env["VERCEL_PROJECT_PRODUCTION_URL"]?.trim();
  if (host) return `https://${host.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  return config.vercel.url?.replace(/\/+$/, "");
}

/**
 * On Vercel, a retried job runs in its own invocation: carry-out calls the job's cron URL with
 * force and the decision id (the handler reads the replay from the decision) and confirms only
 * that the call was accepted. Undefined when the host isn't Vercel or the URL or secret is missing.
 */
export function vercelDispatch(config: ArtemisConfig, env: NodeJS.ProcessEnv, fetchFn: FetchLike): DispatchJob | undefined {
  if (config.host !== "vercel") return undefined;
  const origin = productionOrigin(config, env);
  const secret = env["CRON_SECRET"];
  if (!origin || !secret || isPlaceholderSecret(secret)) return undefined;
  return async (job, { decisionId }) => {
    const url = `${origin}${CRON_PATH}${encodeURIComponent(job)}?force=1&retry=${encodeURIComponent(decisionId)}`;
    let res: Response;
    try {
      res = await fetchFn(url, { method: "GET", headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(config.http.timeoutMs) });
    } catch (err) {
      // No answer: the job may be running; the next cycle looks for its run.
      return { kind: "timeout", reason: errorMessage(err) };
    }
    if (res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { kind: "accepted" };
    }
    const body = (await res.json().catch(() => null)) as { reason?: unknown; error?: unknown } | null;
    if (res.status === 409 && typeof body?.reason === "string") return { kind: "refused", reason: body.reason };
    if (res.status === 503) return { kind: "unavailable", reason: typeof body?.error === "string" ? body.error : "HTTP 503" };
    return { kind: "error", reason: `HTTP ${res.status}` };
  };
}

/** A run-failure decision's replay for one job: its inputs and audience when it is the decision's own job. */
export async function retryReplay(decisionId: string, job: string, deps: { quiver: QuiverClient }): Promise<Replay> {
  const d = await deps.quiver.getDecision(decisionId);
  if (d.action?.skill !== RUN_FAILURE_SKILL) throw new ConfigError(`decision ${decisionId} is not a run-failure decision`);
  const params = d.action.params ?? {};
  if (params["job"] !== job) return {};
  const inputs = params["inputs"];
  const audience = params["audience"];
  return {
    ...(inputs && typeof inputs === "object" && !Array.isArray(inputs) ? { inputs: inputs as Record<string, unknown> } : {}),
    ...(typeof audience === "string" && audience ? { audience } : {}),
  };
}

export { carryoutTimeoutSec } from "./carryout/interval.ts";

/** Connector results by decision id, kept for the life of the process (Railway, a local daemon). */
const carriedOut = new Map<string, OutboundResult>();
const DEFAULT_RERUN_SCOPES = ["quiver.read", "quiver.saveArtifact", "quiver.saveContent", "quiver.research", "quiver.tasks"];

/** One carry-out cycle under its own run (the lock keeps two cycles from overlapping). */
export async function runCarryoutCycle(config: ArtemisConfig, deps: RuntimeDeps = {}): Promise<{ status: "done" | "failed" | "refused"; summary?: CarryoutSummary; reason?: string }> {
  const now = deps.now ?? (() => new Date());
  // The host's limit counts from here (or from the handler's entry): connecting and loading jobs are part of it.
  const invocationStartedAt = deps.invocationStartedAt ?? now().getTime();
  const quiver = await connectQuiver(config, deps);
  const jobs = deps.jobs ?? (await loadJobs(jobsDirFor(config)));
  const tel = startTelemetry({
    config,
    job: CARRYOUT_JOB,
    runId: `local-${now().getTime()}`,
    redact: createRedactor(secretsOf(config)),
    ...(deps.sink ? { sink: deps.sink } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    now: now(),
  });
  const bugs = new BugReporter({ config, quiver, log: () => tel.log, now, ...deps.bugs });
  const unwatch = bugs.watch(quiver, { job: CARRYOUT_JOB });
  const end = async (status: "done" | "failed"): Promise<void> => {
    unwatch();
    quiver.setCallLimit(undefined);
    await bugs.flush();
    await tel.end(status);
  };
  let waitGuard: (ms: number) => boolean = () => true;
  let deadlineAt: number | undefined;
  /**
   * Sends the cycle's bug reports before its final write (no 429 wait, a fixed budget), and
   * returns the finding with the held-back line and any new bug decision added.
   */
  const withBugs = async (finding: Finding): Promise<{ finding: Finding; asked: number }> => {
    const out = await flushBeforeFinish({ bugs, quiver, waitGuard, log: tel.log, ...(deadlineAt !== undefined ? { timeLeftMs: deadlineAt - now().getTime() } : {}), ...(deps.bugs?.flushBudgetMs !== undefined ? { budgetMs: deps.bugs.flushBudgetMs } : {}) });
    const produced = [...finding.produced, ...out.asked.map((id) => ({ kind: "decision" as const, id }))];
    return { finding: withHeldBackNote({ ...finding, produced }, out.held), asked: out.asked.length };
  };
  try {
    const timeoutSec = carryoutTimeoutSec(config);
    const startedAt = now().getTime();
    const started = await quiver.runStarted(CARRYOUT_JOB, timeoutSec, false);
    if (started.status === "refused") {
      bugs.capture({ source: "refusal", reason: started.reason, tool: "run_started", job: CARRYOUT_JOB });
      await end("done");
      return { status: "refused", reason: started.reason };
    }
    tel.setRunId(started.runId);
    // The cycle stops its work the host's reserve short of the limit, so what follows it (bug
    // flush, run_finished) still fits. Reruns and retried jobs inside it end by the same time.
    const host = hostFunctionLimit(config);
    const cycleDeadline = new RunDeadline({ startedAt, invocationStartedAt, timeoutSec, ...(host ? { host } : {}), now: () => now().getTime() });
    // Where the cycle must be over: its own timeout, and the host's kill where the host has one.
    const deadline = Math.min(startedAt + timeoutSec * 1000, host ? invocationStartedAt + host.sec * 1000 : Number.POSITIVE_INFINITY);
    deadlineAt = deadline;
    // Short items (a connector call, a dispatch) may run until the last write's time; long work
    // (reruns, inline jobs) ends the reserve earlier. A short item's worst case is pessimistic
    // (a retry's is 270 s), so holding it to the reserve would stop "Retry now" ever fitting on Hobby.
    const shortDeadline = host ? deadline - FINAL_WRITE_SEC * 1000 : deadline;
    waitGuard = (ms) => now().getTime() + ms < (host ? deadline - KILL_MARGIN_SEC * 1000 : deadline);
    quiver.setWaitGuard(waitGuard);
    const carryLimit = host ? () => shortDeadline - now().getTime() : undefined;
    quiver.setCallLimit(carryLimit);
    // run_finished is held only to the kill, not to the time optional work has.
    const lastWrite = (): void => quiver.setCallLimit(host ? () => deadline - KILL_MARGIN_SEC * 1000 - now().getTime() : undefined);
    let daySpent: number;
    try {
      // Fail closed: without today's spend the day cap cannot be enforced.
      daySpent = await quiver.spend("today");
    } catch (err) {
      const error = `spend unavailable: ${errorMessage(err)}`;
      tel.log.event("carryout.spend_unavailable", { error }, "error");
      const decisionId = await quiver
        .createDecision({
          type: "answer",
          question: `Carry-out did not run: ${error}. Without today's spend the day cap cannot be enforced. What should the agent do?`,
          reason: error,
          idempotency_key: `${started.runId}:failure`,
          created_by: "artemis:carryout",
          action: { skill: ACK_SKILL, params: {} },
        })
        .catch(() => null);
      const { finding, asked } = await withBugs(buildFinding({ headline: "0 carried out", line: `Carry-out failed: ${error}.`, costUsd: 0, failedStep: "start", produced: decisionId ? [{ kind: "decision", id: decisionId }] : [] }));
      lastWrite();
      await quiver.runFinished({ runId: started.runId, status: "failed", costUsd: 0, summary: finding, failedStep: "start", error, decisionsCreated: (decisionId ? 1 : 0) + asked }).catch(() => undefined);
      await end("failed");
      return { status: "failed", reason: error };
    }
    const gateway = new Gateway({
      config,
      daySpentUsd: daySpent,
      telemetry: tel,
      deadline,
      ...(cycleDeadline.hostLimited ? { callLimit: cycleDeadline } : {}),
      now: () => now().getTime(),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.adapterFactory ? { adapterFactory: deps.adapterFactory } : {}),
    });
    const skills = deps.skills ?? skillSourceFor(quiver, deps.env);
    const dispatchJob = vercelDispatch(config, deps.env ?? process.env, deps.fetch ?? ((input, init) => fetch(input, init)));
    if (config.host === "vercel" && !dispatchJob) tel.log.event("carryout.no_dispatch", { reason: "VERCEL_PROJECT_PRODUCTION_URL (or vercel.url) or CRON_SECRET is missing; retries run inside carry-out" }, "warn");
    const outbound = new Outbound({ config, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.governance ? { governance: deps.governance } : {}) });
    try {
      const summary = await runCarryout({
        quiver,
        outbound,
        sleep: deps.sleep ?? realSleep,
        now,
        log: tel.log,
        deadline: new Date(shortDeadline),
        workDeadline: new Date(cycleDeadline.at),
        ...(host ? { hostLimit: host } : {}),
        hasJob: (name) => jobs.has(name),
        jobFor: (skill) => [...jobs.values()].find((j) => j.skill === skill)?.name,
        results: deps.results ?? carriedOut,
        rerunMs: (skill) => ([...jobs.values()].find((j) => j.skill === skill)?.timeoutSec ?? 600) * 1000,
        jobMs: (name) => (jobs.get(name)?.timeoutSec ?? 600) * 1000,
        ...(dispatchJob ? { dispatchJob } : {}),
        runJob: async (name, replay) => {
          // A failed run's "Retry now": the job's own run (its lock, its cost), forced past the
          // once-a-day rule, with the failed run's event and audience. It counts what this cycle
          // has spent but not yet recorded toward the day cap, and this cycle counts what it spent.
          const job = jobs.get(name);
          if (!job) throw new ConfigError(`no job named ${name} in this agent's jobs folder`);
          try {
            const out = await runJob(
              { job, force: true, ...(replay.inputs ? { inputs: replay.inputs } : {}), ...(replay.audience ? { audience: replay.audience } : {}) },
              { config, quiver, ...passDeps(deps), extraDaySpendUsd: gateway.costUsd, invocationStartedAt },
            );
            gateway.addDaySpend(out.costUsd);
            const nothingNew = out.status === "done" && out.finding?.headline === "0 new" ? out.finding.line : undefined;
            return { status: out.status, ...(out.reason ? { reason: out.reason } : {}), ...(nothingNew ? { nothingNew } : {}), ...(out.spendCap ? { spendCap: true } : {}) };
          } finally {
            quiver.setWaitGuard(waitGuard);
            quiver.setCallLimit(carryLimit);
          }
        },
        span: (name, attrs, fn) => tel.span(name, attrs, () => fn()),
        reportBug: async (report) => {
          const res = await bugs.send(report);
          return res.resultUrl ? { resultUrl: res.resultUrl } : {};
        },
        rerunSkill: async (skillName, inputs, decision) => {
          const job = [...jobs.values()].find((j) => j.skill === skillName);
          const audience = typeof inputs["audience"] === "string" ? inputs["audience"] : job?.audience;
          // A rerun runs under its own job name with schedule "other", so it never takes the
          // scheduled job's lock or its once-a-day slot. get_skill opens that run; it is closed
          // here. Its cost stays on the carry-out run, which paid for it, so it records none.
          const rerunJob = rerunSkillJobName(decision.id);
          let skill: Skill;
          try {
            skill = await loadSkill(skills, skillName, { host: "runner", job: rerunJob, timeoutSec: job?.timeoutSec ?? 600, schedule: "other", ...(audience ? { audience } : {}) });
          } catch (err) {
            bugs.capture({ source: "run_failed", step: "start", error: err, job: rerunJob, skill: skillName });
            if (err instanceof SkillLoadError && err.runId) await closeFailedLoad(quiver, tel.log, err.runId, errorMessage(err));
            throw err;
          }
          await raiseExpiredRuns(quiver, tel.log, skill.expiredRunIds, rerunJob, skillName);
          if (skill.refused) {
            bugs.capture({ source: "refusal", reason: skill.refused, tool: "get_skill", job: rerunJob, skill: skillName });
            throw new Error(`${skillName} run refused: ${skill.refused}`);
          }
          try {
            const res = await runSkill(
              {
                skill,
                jobName: CARRYOUT_JOB,
                runId: started.runId,
                scopes: job?.tools ?? DEFAULT_RERUN_SCOPES,
                audience,
                facts: {},
                inputs,
                timeoutSec: job?.timeoutSec ?? 600,
                // The job's own timeout counts from now; the host's limit from the cycle's start.
                deadline: new RunDeadline({ startedAt: now().getTime(), invocationStartedAt, timeoutSec: job?.timeoutSec ?? 600, ...(host ? { host } : {}), now: () => now().getTime() }),
              },
              { config, quiver, gateway, telemetry: tel, now, skills, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
            );
            if (skill.runId) {
              const finding = buildFinding({ headline: res.finish.headline, line: res.finish.line, produced: res.produced, costUsd: 0 });
              await quiver.runFinished({ runId: skill.runId, status: "done", costUsd: 0, summary: finding, decisionsCreated: res.decisionIds.length });
            }
            return res.finish.artifact_url ? { resultUrl: res.finish.artifact_url } : {};
          } catch (err) {
            bugs.capture({ source: "run_failed", step: "carryout", error: err, job: rerunJob, skill: skillName });
            if (skill.runId) {
              const error = errorMessage(err);
              const finding = buildFinding({ headline: "0 outputs", line: `Carry-out rerun failed: ${error}.`, costUsd: 0, failedStep: "carryout" });
              await quiver.runFinished({ runId: skill.runId, status: "failed", costUsd: 0, summary: finding, failedStep: "carryout", error }).catch(() => undefined);
            }
            throw err;
          }
        },
      });
      const { finding, asked } = await withBugs(buildFinding({
        headline: `${summary.done.length} of ${summary.done.length + summary.failed.length + summary.deferred.length + summary.left.length + summary.refused.length} carried out`,
        line: `${summary.declined.length} declined, ${summary.deferred.length + summary.left.length} left answered for the next cycle, ${summary.failed.length} failed${summary.refused.length > 0 ? `, ${summary.refused.length} closed because the host's time limit is too short for them` : ""}${summary.stopped ? `; stopped: ${summary.stopped}` : ""}.`,
        produced: summary.newDecisions.map((id) => ({ kind: "decision" as const, id })),
        costUsd: gateway.costUsd,
        usage: gateway.usage,
      }));
      if (summary.failed.length > 0) {
        const ok = await postWebhook(config.notify.webhook, formatRunNotification(CARRYOUT_JOB, "done", finding), deps.fetch, config.http.timeoutMs);
        if (ok) finding.delivered.push("webhook");
      }
      lastWrite();
      await quiver.runFinished({ runId: started.runId, status: "done", costUsd: gateway.costUsd, summary: finding, decisionsCreated: summary.newDecisions.length + asked, usage: gateway.usage });
      await end("done");
      return { status: "done", summary };
    } catch (err) {
      bugs.capture({ source: "run_failed", step: "carryout", error: err, job: CARRYOUT_JOB });
      const error = errorMessage(err);
      const { finding, asked } = await withBugs(buildFinding({ headline: "0 carried out", line: `Carry-out failed: ${error}.`, costUsd: gateway.costUsd, failedStep: "carryout", usage: gateway.usage }));
      lastWrite();
      await quiver
        .runFinished({ runId: started.runId, status: "failed", costUsd: gateway.costUsd, summary: finding, failedStep: "carryout", error, decisionsCreated: asked, usage: gateway.usage })
        .catch(() => undefined);
      await end("failed");
      return { status: "failed", reason: error };
    }
  } catch (err) {
    tel.log.event("carryout.start_failed", { error: errorMessage(err) }, "error");
    bugs.capture({ source: "run_failed", step: "start", error: err, job: CARRYOUT_JOB });
    await end("failed");
    return { status: "failed", reason: errorMessage(err) };
  } finally {
    if (!deps.quiver) await quiver.close();
  }
}

/** Work a host runs after it has answered the webhook. */
export type DeferredDeploy = { event: DeployEvent; run: () => Promise<void> };
export type Defer = (work: DeferredDeploy) => void | Promise<void>;

/** Runs change-pipeline for an accepted deploy event on its own Quiver connection. */
export async function runDeployEvent(config: ArtemisConfig, event: DeployEvent, deps: RuntimeDeps = {}): Promise<{ status: "done" | "failed" | "refused"; retry: boolean }> {
  const invocationStartedAt = deps.invocationStartedAt ?? (deps.now ?? (() => new Date()))().getTime();
  const quiver = await connectQuiver(config, deps);
  try {
    return await processDeployEvent(event, {
      quiver: async () => quiver,
      runChangePipeline: async (e) => {
        const jobs = deps.jobs ?? (await loadJobs(jobsDirFor(config)));
        const job = [...jobs.values()].find((j) => j.webhook === "deploy");
        if (!job) return { status: "failed" };
        return runJob({ job, inputs: { event: e } }, { config, quiver, ...passDeps(deps), invocationStartedAt });
      },
    });
  } finally {
    if (!deps.quiver) await quiver.close();
  }
}

/** In-process background run (local, Railway): errors are logged, never thrown into the request. */
const runInBackground: Defer = ({ event, run }) => {
  void run().catch((err: unknown) => process.stderr.write(`${JSON.stringify({ event: "deploy.background_failed", sha: event.sha, error: errorMessage(err) })}\n`));
};

/**
 * The deploy webhook: verify and dedupe, answer 202, then run change-pipeline through
 * `defer` (waitUntil on Vercel, the background function on Netlify, an in-process queue on
 * Railway and local). A defer that throws (the work could not be queued) answers 502 and
 * leaves the SHA unseen, so the next delivery or poll retries it.
 */
export async function deployWebhook(
  config: ArtemisConfig,
  req: { rawBody: string; headers: Record<string, string | undefined> },
  deps: RuntimeDeps & { defer?: Defer } = {},
): Promise<WebhookResult> {
  let quiver: QuiverClient | undefined;
  try {
    const accepted = await acceptDeployWebhook(req, { config, quiver: async () => (quiver ??= await connectQuiver(config, deps)) });
    const event = accepted.event;
    if (!event) return accepted.result;
    try {
      await (deps.defer ?? runInBackground)({ event, run: async () => void (await runDeployEvent(config, event, deps)) });
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ event: "deploy.queue_failed", sha: event.sha, error: errorMessage(err) })}\n`);
      return { status: 502, body: { error: "could not queue the run" } };
    }
    return accepted.result;
  } finally {
    if (quiver && !deps.quiver) await quiver.close();
  }
}
