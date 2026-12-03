// Vercel host: `crons` entries in vercel.json (UTC), function files under api/ that call
// the built handler. Hobby: once per day with hour-level precision, 300s functions.
// Pro: per-minute cron, 800s. https://vercel.com/docs/cron-jobs/manage-cron-jobs
// In the agent's checkout the function files import the built dist/; in a client repo they
// import the installed package, and the config and jobs folder ship through includeFiles.
import { join } from "node:path";
import type { ArtemisConfig } from "../../config.ts";
import { ConfigError } from "../../errors.ts";
import type { JobDefinition } from "../../job.ts";
import { isSubDaily, shiftSchedule, toCron } from "../../triggers/schedule.ts";
import { CHECKOUT_LAYOUT, emptyPlan, scheduledEntries, type InstallPlan, type PackageLayout } from "../plan.ts";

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

interface VercelJson {
  crons?: { path: string; schedule: string }[];
  functions?: Record<string, unknown>;
  [key: string]: unknown;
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
  const others = (json.crons ?? []).filter((c) => !c.path.startsWith(CRON_PATH));
  const crons: { path: string; schedule: string }[] = [];
  if (!opts.uninstall) {
    for (const entry of scheduledEntries(config, jobs, { hostedOnly: true })) {
      let schedule = entry.schedule;
      if (config.vercel.plan === "hobby" && isSubDaily(schedule)) {
        if (entry.name !== "carryout") {
          plan.notes.push(`${entry.name} runs more than once a day; Vercel Hobby allows daily crons only, so it is left out`);
          continue;
        }
        schedule = { kind: "daily", hour: 8, minute: 0, source: "daily 08:00" };
        plan.notes.push("carry-out runs daily at 08:00 on Vercel Hobby (once-per-day cron limit); Pro runs it on carryout.everyMinutes");
      }
      crons.push({ path: `${CRON_PATH}${entry.name}`, schedule: toCron(shiftSchedule(schedule, config.timezone, "UTC", opts.now)) });
    }
    for (const job of jobs) if (job.schedule && !job.hosted) plan.notes.push(`${job.name} has hosted: false and runs on local or Railway, not Vercel`);
    if (config.timezone !== "UTC") plan.notes.push(`times converted from ${config.timezone} to UTC; re-run install when daylight saving changes the offset`);
    plan.notes.push("set CRON_SECRET in the Vercel project; the handler rejects cron calls without it");
  }
  const maxDuration = config.vercel.plan === "pro" ? 800 : 300;
  // A client repo has nothing to build: Node strips the types of its config and jobs at runtime.
  const buildCommand = json["buildCommand"] ?? (layout.asDependency ? undefined : "npm run build");
  const next: VercelJson = {
    ...json,
    ...(buildCommand === undefined ? {} : { buildCommand }),
    crons: [...others, ...crons],
    functions: { ...(json.functions ?? {}), "api/**/*.js": { maxDuration, includeFiles: includeGlob(layout.bundleFiles) } },
  };
  if (opts.uninstall) {
    next.crons = others;
    for (const path of Object.keys(files)) plan.removes.push(join(opts.cwd, path));
  } else {
    for (const [path, content] of Object.entries(files)) plan.writes.push({ path: join(opts.cwd, path), content });
  }
  plan.writes.push({ path: join(opts.cwd, "vercel.json"), content: `${JSON.stringify(next, null, 2)}\n` });
  return plan;
}
