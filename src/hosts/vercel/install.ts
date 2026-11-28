// Vercel host: `crons` entries in vercel.json (UTC), function files under api/ that call
// the built handler. Hobby: once per day with hour-level precision, 300s functions.
// Pro: per-minute cron, 800s. https://vercel.com/docs/cron-jobs/manage-cron-jobs
import { join } from "node:path";
import type { ArtemisConfig } from "../../config.ts";
import type { JobDefinition } from "../../job.ts";
import { isSubDaily, shiftSchedule, toCron } from "../../triggers/schedule.ts";
import { emptyPlan, scheduledEntries, type InstallPlan } from "../plan.ts";

export const CRON_PATH = "/api/cron/";

export const VERCEL_FILES: Readonly<Record<string, string>> = Object.freeze({
  "api/cron/[job].js": `// Written by artemis schedule install. Runs one job (or carry-out) per cron invocation.\nexport { GET } from "../../dist/src/hosts/vercel/handler.js";\n`,
  "api/hooks/deploy.js": `// Written by artemis schedule install. GitHub merge and deploy webhook.\nexport { POST } from "../../dist/src/hosts/vercel/handler.js";\n`,
});

interface VercelJson {
  crons?: { path: string; schedule: string }[];
  functions?: Record<string, unknown>;
  [key: string]: unknown;
}

export function vercelPlan(config: ArtemisConfig, jobs: Iterable<JobDefinition>, opts: { cwd: string; now: Date; current?: string; uninstall: boolean }): InstallPlan {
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
  const next: VercelJson = {
    ...json,
    buildCommand: json["buildCommand"] ?? "npm run build",
    crons: [...others, ...crons],
    functions: { ...(json.functions ?? {}), "api/**/*.js": { maxDuration, includeFiles: "{dist,node_modules/artemis-plugin}/**" } },
  };
  if (opts.uninstall) {
    next.crons = others;
    for (const path of Object.keys(VERCEL_FILES)) plan.removes.push(join(opts.cwd, path));
  } else {
    for (const [path, content] of Object.entries(VERCEL_FILES)) plan.writes.push({ path: join(opts.cwd, path), content });
  }
  plan.writes.push({ path: join(opts.cwd, "vercel.json"), content: `${JSON.stringify(next, null, 2)}\n` });
  return plan;
}
