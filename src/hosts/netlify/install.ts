// Netlify host: one scheduled function per job (30-second limit, UTC), each enqueuing the
// background function that runs the job (15-minute limit), plus the deploy webhook.
// https://docs.netlify.com/build/functions/scheduled-functions/
// https://docs.netlify.com/build/functions/background-functions/
import { join } from "node:path";
import type { ArtemisConfig } from "../../config.ts";
import type { JobDefinition } from "../../job.ts";
import { shiftSchedule, toCron } from "../../triggers/schedule.ts";
import { emptyPlan, scheduledEntries, type InstallPlan } from "../plan.ts";

export const FUNCTIONS_DIR = "netlify/functions";
export const TOML_BEGIN = "# >>> artemis-agent (managed by artemis schedule install)";
export const TOML_END = "# <<< artemis-agent";

export function scheduledFunction(name: string, cron: string): string {
  return `// Written by artemis schedule install. Enqueues ${name} on the background function.
import { enqueue } from "../../dist/src/hosts/netlify/functions.js";

export default async () => enqueue(${JSON.stringify(name)});

export const config = { schedule: ${JSON.stringify(cron)} };
`;
}

export const BACKGROUND_FUNCTION = `// Written by artemis schedule install. Runs one job; the "-background" suffix gives it 15 minutes.
export { runBackground as default } from "../../dist/src/hosts/netlify/functions.js";
`;

export const HOOK_FUNCTION = `// Written by artemis schedule install. GitHub merge and deploy webhook.
export { deployHook as default } from "../../dist/src/hosts/netlify/functions.js";

export const config = { path: "/api/hooks/deploy" };
`;

export function tomlBlock(): string[] {
  return [
    TOML_BEGIN,
    "[build]",
    '  command = "npm run build"',
    "[functions]",
    `  directory = "${FUNCTIONS_DIR}"`,
    '  included_files = ["dist/**", "node_modules/artemis-plugin/**"]',
    TOML_END,
  ];
}

export function mergeToml(current: string, block: string[] | null): string {
  const out: string[] = [];
  let inside = false;
  for (const line of current.split("\n")) {
    if (line === TOML_BEGIN) {
      inside = true;
      continue;
    }
    if (line === TOML_END) {
      inside = false;
      continue;
    }
    if (!inside) out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  if (block) out.push(...(out.length > 0 ? [""] : []), ...block);
  return out.join("\n") + "\n";
}

export function netlifyPlan(config: ArtemisConfig, jobs: Iterable<JobDefinition>, opts: { cwd: string; now: Date; currentToml?: string; uninstall: boolean }): InstallPlan {
  const plan = emptyPlan();
  const entries = scheduledEntries(config, jobs, { hostedOnly: true });
  const files: { path: string; content: string }[] = entries.map((e) => ({
    path: join(opts.cwd, FUNCTIONS_DIR, `artemis-${e.name}.mjs`),
    content: scheduledFunction(e.name, toCron(shiftSchedule(e.schedule, config.timezone, "UTC", opts.now))),
  }));
  files.push({ path: join(opts.cwd, FUNCTIONS_DIR, "artemis-run-background.mjs"), content: BACKGROUND_FUNCTION });
  files.push({ path: join(opts.cwd, FUNCTIONS_DIR, "artemis-deploy-hook.mjs"), content: HOOK_FUNCTION });
  if (opts.uninstall) {
    plan.removes.push(...files.map((f) => f.path));
  } else {
    plan.writes.push(...files);
    plan.notes.push("set ARTEMIS_RUN_SECRET in Netlify; the background function rejects unsigned calls");
    if (config.timezone !== "UTC") plan.notes.push(`times converted from ${config.timezone} to UTC; re-run install when daylight saving changes the offset`);
    for (const job of jobs) if (job.schedule && !job.hosted) plan.notes.push(`${job.name} has hosted: false and runs on local or Railway, not Netlify`);
  }
  plan.writes.push({ path: join(opts.cwd, "netlify.toml"), content: mergeToml(opts.currentToml ?? "", opts.uninstall ? null : tomlBlock()) });
  return plan;
}
