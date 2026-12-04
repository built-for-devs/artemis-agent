// Vercel host: one static Vercel Schedule per hosted job plus carry-out in vercel.json
// (`schedules`, each in the config timezone, so daylight saving needs no reinstall), and
// function files under api/ that call the built handler. https://vercel.com/docs/schedules
// Each schedule targets the job's route with GET (a `path` target): the route is shared by
// every job, and Vercel sends CRON_SECRET as a Bearer token to path targets, which the handler
// checks. A private `function` target would need one function per job and no secret, and would
// rule out the manual `?force=1` test call. Legacy `crons` entries this install wrote earlier are
// converted, so no job runs twice.
// In the agent's checkout the function files import the built dist/; in a client repo they
// import the installed package, and the config and jobs folder ship through includeFiles.
import { join } from "node:path";
import type { ArtemisConfig } from "../../config.ts";
import { ConfigError } from "../../errors.ts";
import type { JobDefinition } from "../../job.ts";
import { toCron, type Schedule } from "../../triggers/schedule.ts";
import { evenIntervalAtLeast } from "../../carryout/interval.ts";
import { CHECKOUT_LAYOUT, emptyPlan, scheduledEntries, type InstallPlan, type PackageLayout } from "../plan.ts";
import { inReserveBand, overLimitMessage, reserveWarning, rerunsCaveat } from "../function-limit.ts";
import { PLAN_NAMES, vercelFunctionLimitSec, vercelMinIntervalMinutes } from "./limits.ts";

export const CRON_PATH = "/api/cron/";

const CRON_FILE = "api/cron/[job].js";
const HOOK_FILE = "api/hooks/deploy.js";

function vercelFiles(handler: string): Readonly<Record<string, string>> {
  return Object.freeze({
    [CRON_FILE]: `// Written by artemis schedule install. Runs one job (or carry-out) per cron invocation.\nexport { GET } from "${handler}";\n`,
    [HOOK_FILE]: `// Written by artemis schedule install. GitHub merge and deploy webhook.\nexport { POST } from "${handler}";\n`,
  });
}

/** Function files in the agent's checkout: they re-export the built handler. */
export const VERCEL_FILES = vercelFiles("../../dist/src/hosts/vercel/handler.js");
/** Function files in a client repo: they re-export the installed package's handler. */
export const VERCEL_PACKAGE_FILES = vercelFiles("artemis-agent/hosts/vercel");

/** vercel.json caps functions[].includeFiles at 256 characters. */
export const INCLUDE_FILES_MAX = 256;

/** One includeFiles glob for every file the functions load at runtime; throws when it passes Vercel's cap. */
export function includeGlob(files: string[]): string {
  const glob = files.length === 1 ? files[0]! : `{${files.join(",")}}`;
  if (glob.length > INCLUDE_FILES_MAX) {
    throw new ConfigError(
      `vercel.json includeFiles would be ${glob.length} characters (${glob}); Vercel allows ${INCLUDE_FILES_MAX}. Shorten the config file path or jobsDir. Nothing was written.`,
    );
  }
  return glob;
}

/** A static schedule as vercel.json declares it. */
export interface VercelSchedule {
  schedule: string;
  timezone?: string;
  path?: string;
  requestMethod?: string;
  [key: string]: unknown;
}

interface VercelJson {
  crons?: { path: string; schedule: string }[];
  schedules?: Record<string, VercelSchedule>;
  functions?: Record<string, unknown>;
  [key: string]: unknown;
}

/** The schedule name for a job: stable, since renaming a schedule resets its history. */
export function scheduleName(job: string): string {
  return `artemis-${job}`;
}

const SCHEDULE_PREFIX = "artemis-";

/**
 * A legacy cron an earlier install wrote: exactly /api/cron/<name>, no query, where <name> is
 * carryout or a job this install knows. Every other cron, even one under /api/cron/, is the user's.
 */
const ourCron = (path: unknown, known: ReadonlySet<string>): boolean =>
  typeof path === "string" && path.startsWith(CRON_PATH) && known.has(path.slice(CRON_PATH.length));

/** A schedule this install owns: an artemis-<job> name whose target is exactly /api/cron/<job>. */
const ourSchedule = (name: string, s: VercelSchedule): boolean => name.startsWith(SCHEDULE_PREFIX) && s.path === `${CRON_PATH}${name.slice(SCHEDULE_PREFIX.length)}`;


/** The schedule to install, or a note saying why it is left out or changed. */
function fitToPlan(config: ArtemisConfig, name: string, schedule: Schedule): { schedule?: Schedule; note?: string } {
  if (schedule.kind !== "interval") return { schedule };
  const min = vercelMinIntervalMinutes(config.vercel.plan);
  const plan = PLAN_NAMES[config.vercel.plan];
  if (schedule.minutes < min && name !== "carryout") {
    return { note: `${name} runs every ${schedule.minutes} minutes; Vercel ${plan} runs a schedule at most every ${min} minutes, so it is left out` };
  }
  // The next even interval at or above both the request and the plan's floor.
  const minutes = evenIntervalAtLeast(Math.max(schedule.minutes, min));
  if (minutes === schedule.minutes) return { schedule };
  const why = schedule.minutes < min ? `Vercel ${plan} runs a schedule at most every ${min} minutes` : `a cron schedule can't run every ${schedule.minutes} minutes at even gaps`;
  return { schedule: { kind: "interval", minutes, source: `every ${minutes}m` }, note: `${name === "carryout" ? "carry-out" : name} runs every ${minutes} minutes, not ${schedule.minutes}: ${why}` };
}

export function vercelPlan(
  config: ArtemisConfig,
  jobs: Iterable<JobDefinition>,
  opts: { cwd: string; now: Date; current?: string; uninstall: boolean; layout?: PackageLayout },
): InstallPlan {
  const layout = opts.layout ?? CHECKOUT_LAYOUT;
  const files = layout.asDependency ? VERCEL_PACKAGE_FILES : VERCEL_FILES;
  const plan = emptyPlan();
  let json: VercelJson = {};
  if (opts.current) json = JSON.parse(opts.current) as VercelJson;
  const jobList = [...jobs];
  const known = new Set(["carryout", ...jobList.map((j) => j.name)]);
  const oldCrons = json.crons ?? [];
  const convertedCrons = oldCrons.filter((c) => ourCron(c.path, known));
  const otherCrons = oldCrons.filter((c) => !ourCron(c.path, known));
  const otherSchedules = Object.fromEntries(Object.entries(json.schedules ?? {}).filter(([name, s]) => !ourSchedule(name, s)));
  const schedules: Record<string, VercelSchedule> = {};
  const limit = vercelFunctionLimitSec(config.vercel.plan);
  const planName = PLAN_NAMES[config.vercel.plan];
  if (!opts.uninstall) {
    for (const entry of scheduledEntries(config, jobList, { hostedOnly: true })) {
      const fitted = fitToPlan(config, entry.name, entry.schedule);
      if (fitted.note) plan.notes.push(fitted.note);
      if (!fitted.schedule) continue;
      const name = scheduleName(entry.name);
      if (name in otherSchedules) {
        throw new ConfigError(`vercel.json already has a schedule named ${name} that targets ${String(otherSchedules[name]!.path ?? "something else")}, not ${CRON_PATH}${entry.name}. Rename that schedule or the job. Nothing was written.`);
      }
      schedules[name] = { schedule: toCron(fitted.schedule), timezone: config.timezone, path: `${CRON_PATH}${entry.name}`, requestMethod: "GET" };
    }
    for (const job of jobList) {
      if (job.schedule && !job.hosted) plan.notes.push(`${job.name} has hosted: false and runs on local or Railway, not Vercel`);
      const host = { sec: limit, label: `Vercel ${planName}`, canRaise: true };
      if (job.hosted && job.timeoutSec > host.sec) plan.notes.push(overLimitMessage(config, job, host));
      else if (job.hosted && inReserveBand(job.timeoutSec, host)) plan.notes.push(reserveWarning(config, job, host));
    }
    const reruns = rerunsCaveat(jobList, { sec: limit, label: `Vercel ${planName}`, canRaise: true });
    if (reruns) plan.notes.push(reruns);
    if (convertedCrons.length > 0) {
      const n = convertedCrons.length;
      plan.notes.push(`converted ${n} cron${n === 1 ? "" : "s"} an earlier install wrote (${convertedCrons.map((c) => c.path).join(", ")}) to Vercel Schedules; each job is scheduled once, and your other crons are kept`);
    }
    plan.notes.push(`schedules run in ${config.timezone}, daylight saving included; re-run install only when jobs or the timezone change`);
    plan.notes.push("set CRON_SECRET (32+ characters: openssl rand -hex 32) in the Vercel project, then redeploy; the handler rejects calls without it");
  }
  const maxDuration = limit;
  // A client repo has nothing to build: Node strips the types of its config and jobs at runtime.
  const buildCommand = json["buildCommand"] ?? (layout.asDependency ? undefined : "npm run build");
  const { crons: _crons, schedules: _schedules, ...rest } = json;
  const allSchedules = { ...otherSchedules, ...schedules };
  const next: VercelJson = {
    ...rest,
    ...(buildCommand === undefined ? {} : { buildCommand }),
    ...(otherCrons.length > 0 ? { crons: otherCrons } : {}),
    ...(Object.keys(allSchedules).length > 0 ? { schedules: allSchedules } : {}),
    functions: { ...(json.functions ?? {}), "api/**/*.js": { maxDuration, includeFiles: includeGlob(layout.bundleFiles) } },
  };
  if (opts.uninstall) {
    for (const path of Object.keys(files)) plan.removes.push(join(opts.cwd, path));
  } else {
    for (const [path, content] of Object.entries(files)) plan.writes.push({ path: join(opts.cwd, path), content });
  }
  plan.writes.push({ path: join(opts.cwd, "vercel.json"), content: `${JSON.stringify(next, null, 2)}\n` });
  return plan;
}
