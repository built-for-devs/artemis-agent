// `artemis doctor`: config valid, Quiver reachable with the agent key and listing the tools
// the agent needs, provider keys present, Treg paths routed, host tooling found, telemetry
// mode (and a test span in OTLP mode). A passing service resumes jobs paused for it.
import { execFileSync } from "node:child_process";
import { TregClient } from "../adapters/treg/index.ts";
import { REPORT_BUG_TOOL } from "../bugs/contract.ts";
import type { ArtemisConfig } from "../config.ts";
import type { FetchLike } from "../connectors/http.ts";
import { requestJson } from "../connectors/http.ts";
import { errorMessage } from "../errors.ts";
import type { JobDefinition } from "../job.ts";
import { priceFor } from "../gateway/prices.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { FORBIDDEN_TOOLS, REQUIRED_PART1_TOOLS, SKILL_TOOLS } from "../quiver/tools.ts";
import { LocalSkillSource, skillSourceFor, type SkillSource } from "../skills/loader.ts";
import { sendTestSpan, telemetryMode } from "../telemetry/index.ts";

export interface Check {
  service: string;
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorDeps {
  connectQuiver: () => Promise<QuiverClient>;
  /** Where skills load from; defaults to Quiver (or ARTEMIS_SKILLS_DIR). */
  skills?: SkillSource;
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  which?: (bin: string) => boolean;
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

export async function doctor(config: ArtemisConfig, jobs: JobDefinition[], deps: DoctorDeps): Promise<Check[]> {
  const checks: Check[] = [{ service: "config", name: "config valid", ok: true, detail: `host ${config.host}, timezone ${config.timezone}` }];
  const add = (service: string, name: string, ok: boolean, detail: string) => checks.push({ service, name, ok, detail });

  // Quiver
  let quiver: QuiverClient | undefined;
  let names: string[] = [];
  try {
    quiver = await deps.connectQuiver();
    names = await quiver.serverToolNames();
    add("quiver", "reachable with the agent key", true, `${names.length} tools listed`);
    const missing = REQUIRED_PART1_TOOLS.filter((t) => !names.includes(t));
    add("quiver", "Part 1 tools listed", missing.length === 0, missing.length === 0 ? "all present" : `missing: ${missing.join(", ")}`);
    const exposed = (await quiver.listTools()).map((t) => t.name).filter((n) => FORBIDDEN_TOOLS.includes(n));
    add("quiver", "context write tools hidden from the agent", exposed.length === 0, exposed.length === 0 ? "none exposed" : exposed.join(", "));
  } catch (err) {
    add("quiver", "reachable with the agent key", false, errorMessage(err));
  }

  // Bug reports: informational, never a failure.
  const bugs = config.bugReports;
  add("bugs", "bug reports", true, `mode ${bugs.mode}, at most ${bugs.maxPerDay} a day`);
  add(
    "bugs",
    "report_bug served",
    true,
    names.includes(REPORT_BUG_TOOL)
      ? "Quiver serves report_bug"
      : quiver
        ? "not served: reports go to the run log with a prefilled GitHub issue link"
        : "unknown: Quiver unreachable; reports go to the run log with a prefilled GitHub issue link",
  );

  // Models
  for (const tier of ["design", "draft", "judge"] as const) {
    const model = config.models[tier];
    try {
      priceFor(model, config.models.prices);
      add(config.models.provider, `${tier} model priced`, true, model);
    } catch (err) {
      add(config.models.provider, `${tier} model priced`, false, errorMessage(err));
    }
  }
  for (const [provider, key] of Object.entries(config.models.keys)) {
    if (key) add(provider, "provider key present", true, `${key.slice(0, 4)}…`);
  }

  // Treg
  if (config.treg.token) {
    const treg = new TregClient({ token: config.treg.token, timeoutMs: config.http.timeoutMs, ...(config.treg.org ? { org: config.treg.org } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}) });
    for (const r of await treg.checkPaths()) add("treg", `path ${r.path}`, r.ok, r.detail);
  } else {
    add("treg", "configured", true, "not configured: Google AI Overviews, AI Mode and paid data are skipped");
  }

  // Connectors
  if (config.connectors.github) {
    try {
      await requestJson("github", "https://api.github.com/user", {
        timeoutMs: config.http.timeoutMs,
        headers: { Authorization: `Bearer ${config.connectors.github}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "artemis-agent" },
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      add("github", "token accepted", true, "GET /user ok");
    } catch (err) {
      add("github", "token accepted", false, errorMessage(err));
    }
  }
  if (config.connectors.x) {
    try {
      // GET /2/users/me needs users.read, which posting already requires: https://docs.x.com/x-api/users/user-lookup-me
      await requestJson("x", "https://api.x.com/2/users/me", { timeoutMs: config.http.timeoutMs, headers: { Authorization: `Bearer ${config.connectors.x}` }, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
      add("x", "token accepted", true, "GET /2/users/me ok");
    } catch (err) {
      add("x", "token accepted", false, errorMessage(err));
    }
  }
  if (config.connectors.linkedin && !config.connectors.linkedinAuthor) add("linkedin", "author URN set", false, "connectors.linkedinAuthor is required to post");
  if (config.connectors.email && !config.connectors.emailFrom) add("email", "from address set", false, "connectors.emailFrom is required to send");
  if (config.watch.repos.length > 0 && !config.watch.deployHookSecret && config.host !== "local") {
    add("webhook", "deploy hook secret", false, "watch.deployHookSecret is required for /api/hooks/deploy");
  }

  // Skills: list_skills over Quiver's MCP, or the local catalog ARTEMIS_SKILLS_DIR names.
  await checkSkills(add, jobs, names, quiver, deps);

  // Host tooling
  const which = deps.which ?? defaultWhich;
  const tool = { local: process.platform === "darwin" ? "launchctl" : "crontab", vercel: "vercel", netlify: "netlify", railway: "node" }[config.host];
  add("host", `${tool} found`, which(tool), which(tool) ? "on PATH" : `${tool} not on PATH`);

  // Telemetry
  const mode = telemetryMode(deps.env);
  if (mode === "otlp") {
    const res = await (deps.testSpan ?? (() => sendTestSpan()))();
    add("telemetry", "OTLP endpoint accepted a test span", res.ok, res.ok ? (deps.env ?? process.env)["OTEL_EXPORTER_OTLP_ENDPOINT"] ?? "" : res.error ?? "failed");
  } else {
    add("telemetry", "mode", true, config.host === "local" || config.host === "railway" ? `local: ${config.logs.dir}/<job>/<run_id>.jsonl` : "local: stdout (host log stream)");
  }

  // Resume jobs paused for a service that now passes. A paused carry-out connector
  // (carryout-<connector>) resumes only when doctor actually checked that connector's key.
  if (quiver) {
    try {
      const failing = new Set(checks.filter((c) => !c.ok).map((c) => c.service));
      const verified = new Set(checks.filter((c) => c.ok && c.name === "token accepted").map((c) => c.service));
      for (const j of await quiver.listJobs()) {
        // A job paused because Quiver served no skill tools resumes once the skills checks pass.
        const service = /^auth (\S+)/.exec(j.paused_reason ?? "")?.[1] ?? (/^skills unavailable/.test(j.paused_reason ?? "") ? "skills" : undefined);
        const connectorJob = /^carryout-(\w+)$/.exec(j.job)?.[1];
        if (j.paused && connectorJob && !verified.has(connectorJob)) {
          add(connectorJob, `${j.job} still paused`, false, `doctor cannot verify the ${connectorJob} key; answer the carry-out decision to resume`);
          continue;
        }
        if (j.paused && service && !failing.has(service)) {
          await quiver.resumeJob(j.job);
          add(service, `resumed ${j.job}`, true, `was paused: ${j.paused_reason}`);
        }
      }
    } catch (err) {
      add("quiver", "paused jobs checked", false, errorMessage(err));
    }
    await quiver.close();
  }
  return checks;
}

export function formatChecks(checks: Check[]): string {
  return checks.map((c) => `${c.ok ? "ok  " : "FAIL"} ${c.service.padEnd(10)} ${c.name}: ${c.detail}`).join("\n");
}

async function checkSkills(
  add: (service: string, name: string, ok: boolean, detail: string) => void,
  jobs: JobDefinition[],
  names: string[],
  quiver: QuiverClient | undefined,
  deps: DoctorDeps,
): Promise<void> {
  try {
    const localDir = (deps.env ?? process.env)["ARTEMIS_SKILLS_DIR"];
    const skills = deps.skills ?? (quiver ? skillSourceFor(quiver, deps.env) : localDir ? new LocalSkillSource(localDir) : undefined);
    if (!skills) {
      add("skills", "catalog listed", false, "Quiver unreachable and ARTEMIS_SKILLS_DIR not set");
      return;
    }
    if (skills.origin === "quiver") {
      const absent = SKILL_TOOLS.filter((t) => !names.includes(t));
      add("skills", "skill tools listed", absent.length === 0, absent.length === 0 ? SKILL_TOOLS.join(", ") : `missing: ${absent.join(", ")}`);
    }
    const listed = await skills.listSkills({ kind: "skill" });
    const available = new Set(listed.skills.map((s) => s.name));
    const missing = jobs.filter((j) => !available.has(j.skill)).map((j) => `${j.name} → ${j.skill}`);
    const where = skills.origin === "quiver" ? "Quiver" : "the local catalog";
    add("skills", `job skills in ${where}`, missing.length === 0, missing.length === 0 ? `${available.size} skills, catalog ${listed.catalog_version}` : `missing: ${missing.join(", ")}`);
  } catch (err) {
    add("skills", "catalog listed", false, errorMessage(err));
  }
}
