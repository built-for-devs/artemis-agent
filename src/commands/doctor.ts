// `artemis doctor`: checks what the loaded jobs need, in plain words, at three levels: ok,
// WARN (worth fixing, jobs still run) and FAIL (a loaded job can't run until it is fixed).
// Covers the config, the Quiver key's kind and the tools and context the jobs read, model keys
// (each tested with a models-list call), Treg, connectors, skills, the host and telemetry.
// A service that passes resumes jobs paused for it.
import { execFileSync } from "node:child_process";
import { TregClient } from "../adapters/treg/index.ts";
import { REPORT_BUG_TOOL } from "../bugs/contract.ts";
import { secretsOf, type ArtemisConfig } from "../config.ts";
import type { FetchLike } from "../connectors/http.ts";
import { requestJson } from "../connectors/http.ts";
import { errorMessage } from "../errors.ts";
import type { JobDefinition } from "../job.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { SKILL_TOOLS } from "../quiver/tools.ts";
import type { SkillEntry } from "../skills/contract.ts";
import { LocalSkillSource, skillSourceFor, type SkillSource } from "../skills/loader.ts";
import { sendTestSpan, telemetryMode } from "../telemetry/index.ts";
import { TREG_SCOPES } from "../runner/tools.ts";
import { makeCheck, originOf, otlpHeaderValues, scrubSecrets, type Check, type CheckSink } from "./doctor-checks.ts";
import { checkCarryoutInterval, checkCronSecret, checkHostedTimeouts, checkHostTooling } from "./doctor-host.ts";
import { checkModels } from "./doctor-models.ts";
import { checkJobTools, checkKeyKind, checkWorkspace } from "./doctor-quiver.ts";

export { doctorExitCode, formatChecks, LEGEND, type Check, type CheckLevel } from "./doctor-checks.ts";

export interface DoctorDeps {
  connectQuiver: () => Promise<QuiverClient>;
  /** Where skills load from; defaults to Quiver (or ARTEMIS_SKILLS_DIR). */
  skills?: SkillSource;
  /** Used for every HTTP check: model keys, Treg, connectors. Defaults to global fetch. */
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  which?: (bin: string) => boolean;
  platform?: NodeJS.Platform;
  testSpan?: () => Promise<{ ok: boolean; error?: string }>;
}

const defaultWhich = (bin: string): boolean => {
  try {
    execFileSync("/usr/bin/which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Jobs that use GitHub: a rejected token stops them; otherwise it only stops carry-out PRs. */
const usesGithub = (jobs: readonly JobDefinition[]): boolean => jobs.some((j) => j.tools.some((t) => t.startsWith("repo.")));

export async function doctor(config: ArtemisConfig, jobs: JobDefinition[], deps: DoctorDeps): Promise<Check[]> {
  const checks: Check[] = [makeCheck("config", "config", "ok", `loaded: host ${config.host}, timezone ${config.timezone}, ${jobs.length} job${jobs.length === 1 ? "" : "s"}`)];
  const env = deps.env ?? process.env;
  // No line doctor prints may hold any part of a secret, even from an error message.
  const secrets = [...secretsOf(config), ...Object.values(config.models.keys).filter((k): k is string => Boolean(k)), env["CRON_SECRET"] ?? "", ...otlpHeaderValues(env)];
  const add: CheckSink = (service, name, level, detail) => checks.push(makeCheck(service, name, level, scrubSecrets(detail, secrets)));
  const fetchFn: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));

  // Quiver: the key kind first, then the tools the jobs need.
  let quiver: QuiverClient | undefined;
  let names: string[] = [];
  try {
    quiver = await deps.connectQuiver();
    names = await quiver.serverToolNames();
    checkKeyKind(add, names);
    checkJobTools(add, names, jobs);
  } catch (err) {
    add("quiver", "key", "fail", `Can't reach Quiver with the agent key: ${errorMessage(err)}. No job can run. Check QUIVER_MCP_URL and QUIVER_AGENT_KEY.`);
  }

  // Bug reports: informational, never a failure.
  const bugs = config.bugReports;
  add("bugs", "bug reports", "ok", `mode ${bugs.mode}, at most ${bugs.maxPerDay} a day`);
  add(
    "bugs",
    "report_bug served",
    "ok",
    names.includes(REPORT_BUG_TOOL)
      ? "Quiver serves report_bug"
      : quiver
        ? "not served: reports go to the run log with a prefilled GitHub issue link"
        : "unknown: Quiver unreachable; reports go to the run log with a prefilled GitHub issue link",
  );

  await checkModels(add, config, { fetch: fetchFn });
  await checkTreg(add, config, jobs, deps.fetch);
  await checkConnectors(add, config, jobs, fetchFn);

  // Skills: list_skills over Quiver's MCP, or the local catalog ARTEMIS_SKILLS_DIR names.
  const listed = await checkSkills(add, jobs, names, quiver, deps);
  if (quiver) await checkWorkspace(add, quiver, jobs, listed);

  checkHostTooling(add, config, deps.which ?? defaultWhich, deps.platform);
  checkCronSecret(add, config, env);
  checkHostedTimeouts(add, config, jobs);
  checkCarryoutInterval(add, config);

  // Telemetry
  const mode = telemetryMode(deps.env);
  if (mode === "otlp") {
    const res = await (deps.testSpan ?? (() => sendTestSpan()))();
    if (res.ok) add("telemetry", "OTLP endpoint", "ok", `accepted a test span: ${originOf(env["OTEL_EXPORTER_OTLP_ENDPOINT"])}`);
    else add("telemetry", "OTLP endpoint", "warn", `didn't accept a test span (${res.error ?? "failed"}). Jobs run, but their traces won't arrive. Check OTEL_EXPORTER_OTLP_ENDPOINT.`);
  } else {
    add("telemetry", "mode", "ok", config.host === "local" || config.host === "railway" ? `local: ${config.logs.dir}/<job>/<run_id>.jsonl` : "local: stdout (host log stream)");
  }

  if (quiver) {
    await resumePaused(add, checks, quiver);
    await quiver.close();
  }
  return checks;
}

async function checkTreg(add: CheckSink, config: ArtemisConfig, jobs: readonly JobDefinition[], fetchFn: FetchLike | undefined): Promise<void> {
  if (!config.treg.token) {
    add("treg", "configured", "ok", "not configured: Google AI Overviews, AI Mode and paid data are skipped");
    return;
  }
  const treg = new TregClient({ token: config.treg.token, timeoutMs: config.http.timeoutMs, ...(config.treg.org ? { org: config.treg.org } : {}), ...(fetchFn ? { fetch: fetchFn } : {}) });
  // A job with a Treg-backed scope calls Treg; a rejected token fails its run (auth treg).
  const users = jobs.filter((j) => j.tools.some((t) => TREG_SCOPES.includes(t))).map((j) => j.name);
  for (const r of await treg.checkPaths()) {
    if (r.ok) add("treg", `path ${r.path}`, "ok", r.detail);
    else if (/^auth \d+/.test(r.detail)) {
      add("treg", `path ${r.path}`, users.length > 0 ? "fail" : "warn", `Treg rejected the token (${r.detail.slice(5)}). ${users.length > 0 ? `${users.join(", ")} will fail` : "No loaded job reads paid data, so nothing fails yet"}. Create a new Treg token and set TREG_TOKEN.`);
    } else add("treg", `path ${r.path}`, "warn", `${r.detail}. Jobs run without this data.`);
  }
}

async function tokenAccepted(service: string, url: string, headers: Record<string, string>, config: ArtemisConfig, fetchFn: FetchLike): Promise<string | undefined> {
  try {
    await requestJson(service, url, { timeoutMs: config.http.timeoutMs, headers, fetch: fetchFn });
    return undefined;
  } catch (err) {
    return errorMessage(err);
  }
}

async function checkConnectors(add: CheckSink, config: ArtemisConfig, jobs: readonly JobDefinition[], fetchFn: FetchLike): Promise<void> {
  const c = config.connectors;
  if (c.github) {
    const headers = { Authorization: `Bearer ${c.github}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "artemis-agent" };
    const error = await tokenAccepted("github", "https://api.github.com/user", headers, config, fetchFn);
    if (!error) add("github", "token accepted", "ok", "GET /user ok");
    else {
      const blocks = usesGithub(jobs);
      add("github", "token accepted", blocks ? "fail" : "warn", `GitHub rejected GITHUB_TOKEN (${error}). ${blocks ? "Jobs that read repos can't run" : "Pull requests from answered decisions will fail"}. Create a new token.`);
    }
  }
  if (c.x) {
    // GET /2/users/me needs users.read, which posting already requires: https://docs.x.com/x-api/users/user-lookup-me
    const error = await tokenAccepted("x", "https://api.x.com/2/users/me", { Authorization: `Bearer ${c.x}` }, config, fetchFn);
    if (!error) add("x", "token accepted", "ok", "GET /2/users/me ok");
    else add("x", "token accepted", "warn", `X rejected the token (${error}). Posts from answered decisions will fail. Create a new token.`);
  }
  if (c.linkedin && !c.linkedinAuthor) add("linkedin", "author URN set", "warn", "connectors.linkedinAuthor isn't set, so posting to LinkedIn will fail. Jobs still run.");
  if (c.email && !c.emailFrom) add("email", "from address set", "warn", "connectors.emailFrom isn't set, so sending email will fail. Jobs still run.");
  checkProductRepos(add, config);
  if (config.watch.repos.length > 0 && !config.watch.deployHookSecret && config.host !== "local") {
    add("webhook", "deploy hook secret", "warn", "Watched repos are set, but the deploy hook is off: /api/hooks/deploy answers 503. Set DEPLOY_HOOK_SECRET (16+ characters) to turn it on.");
  }
}

/**
 * MERGE POINT (artemis-agent PR #16): replace this body with productReposStatus(config) from that
 * PR. Until then, `product.repos` is read defensively because this branch's config has no
 * `product` key.
 */
export function checkProductRepos(add: CheckSink, config: ArtemisConfig): void {
  const repos = (config as { product?: { repos?: unknown } }).product?.repos;
  if (!Array.isArray(repos) || repos.length === 0) return;
  if (config.connectors.github) add("github", "product repos", "ok", `${repos.length} product repo${repos.length === 1 ? "" : "s"} set, and GITHUB_TOKEN is set`);
  else add("github", "product repos", "warn", "Product repos are set but GITHUB_TOKEN isn't; product-sync will skip. Set GITHUB_TOKEN (read-only) to turn it on.");
}

/** Resume jobs paused for a service that now passes. A paused carry-out connector resumes only once its key was checked. */
async function resumePaused(add: CheckSink, checks: readonly Check[], quiver: QuiverClient): Promise<void> {
  try {
    const failing = new Set(checks.filter((c) => !c.ok).map((c) => c.service));
    const verified = new Set(checks.filter((c) => c.ok && c.name === "token accepted").map((c) => c.service));
    for (const j of await quiver.listJobs()) {
      // A job paused because Quiver served no skill tools resumes once the skills checks pass.
      const service = /^auth (\S+)/.exec(j.paused_reason ?? "")?.[1] ?? (/^skills unavailable/.test(j.paused_reason ?? "") ? "skills" : undefined);
      const connectorJob = /^carryout-(\w+)$/.exec(j.job)?.[1];
      if (j.paused && connectorJob && !verified.has(connectorJob)) {
        add(connectorJob, `${j.job} still paused`, "warn", `doctor can't check the ${connectorJob} key. Answer the carry-out decision in Quiver to resume it.`);
        continue;
      }
      if (j.paused && service && !failing.has(service)) {
        await quiver.resumeJob(j.job);
        add(service, `resumed ${j.job}`, "ok", `was paused: ${j.paused_reason}`);
      }
    }
  } catch (err) {
    add("quiver", "paused jobs checked", "warn", `doctor couldn't check for paused jobs: ${errorMessage(err)}`);
  }
}

/** Skill tools listed, every job's skill in the catalog; returns the listed skills by name. */
async function checkSkills(add: CheckSink, jobs: JobDefinition[], names: string[], quiver: QuiverClient | undefined, deps: DoctorDeps): Promise<Map<string, SkillEntry>> {
  const byName = new Map<string, SkillEntry>();
  try {
    const localDir = (deps.env ?? process.env)["ARTEMIS_SKILLS_DIR"];
    const skills = deps.skills ?? (quiver ? skillSourceFor(quiver, deps.env) : localDir ? new LocalSkillSource(localDir) : undefined);
    if (!skills) {
      add("skills", "catalog listed", "fail", "Quiver is unreachable and ARTEMIS_SKILLS_DIR isn't set, so no skill can load and no job can run.");
      return byName;
    }
    if (skills.origin === "quiver") {
      const absent = SKILL_TOOLS.filter((t) => !names.includes(t));
      if (absent.length === 0) add("skills", "skill tools listed", "ok", SKILL_TOOLS.join(", "));
      else add("skills", "skill tools listed", "fail", `missing: ${absent.join(", ")}. Quiver isn't serving skills to this key, so no job can run. Ask Built for Devs.`);
    }
    const listed = await skills.listSkills({ kind: "skill" });
    for (const s of listed.skills) byName.set(s.name, s);
    const missing = jobs.filter((j) => !byName.has(j.skill)).map((j) => `${j.name} → ${j.skill}`);
    const where = skills.origin === "quiver" ? "Quiver" : "the local catalog";
    if (missing.length === 0) add("skills", `job skills in ${where}`, "ok", `${byName.size} skills, catalog ${listed.catalog_version}`);
    else add("skills", `job skills in ${where}`, "fail", `missing: ${missing.join(", ")}. Those jobs can't run. Check the skill name in each job file.`);
  } catch (err) {
    add("skills", "catalog listed", "fail", `${errorMessage(err)}. No skill can load, so no job can run.`);
  }
  return byName;
}

