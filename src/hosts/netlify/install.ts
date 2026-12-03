// Netlify host: one scheduled function per job (30-second limit, UTC), each enqueuing the
// background function that runs the job (15-minute limit), plus the deploy webhook.
// https://docs.netlify.com/build/functions/scheduled-functions/
// https://docs.netlify.com/build/functions/background-functions/
// In the agent's checkout the functions import the built dist/; in a client repo they import
// the installed package, and the config and jobs folder ship through included_files.
import { join } from "node:path";
import type { ArtemisConfig } from "../../config.ts";
import type { JobDefinition } from "../../job.ts";
import { shiftSchedule, toCron } from "../../triggers/schedule.ts";
import { CHECKOUT_LAYOUT, emptyPlan, scheduledEntries, type InstallPlan, type PackageLayout } from "../plan.ts";

export const FUNCTIONS_DIR = "netlify/functions";
export const TOML_BEGIN = "# >>> artemis-agent (managed by artemis schedule install)";
export const TOML_END = "# <<< artemis-agent";

const CHECKOUT_MODULE = "../../dist/src/hosts/netlify/functions.js";
const PACKAGE_MODULE = "artemis-agent/hosts/netlify";

function functionsModule(layout: PackageLayout): string {
  return layout.asDependency ? PACKAGE_MODULE : CHECKOUT_MODULE;
}

export function scheduledFunction(name: string, cron: string, layout: PackageLayout = CHECKOUT_LAYOUT): string {
  return `// Written by artemis schedule install. Enqueues ${name} on the background function.
import { enqueue } from "${functionsModule(layout)}";

export default async () => enqueue(${JSON.stringify(name)});

export const config = { schedule: ${JSON.stringify(cron)} };
`;
}

export function backgroundFunction(layout: PackageLayout = CHECKOUT_LAYOUT): string {
  return `// Written by artemis schedule install. Runs one job; the "-background" suffix gives it 15 minutes.
export { runBackground as default } from "${functionsModule(layout)}";
`;
}

export function hookFunction(layout: PackageLayout = CHECKOUT_LAYOUT): string {
  return `// Written by artemis schedule install. GitHub merge and deploy webhook.
export { deployHook as default } from "${functionsModule(layout)}";

export const config = { path: "/api/hooks/deploy" };
`;
}

export const BACKGROUND_FUNCTION = backgroundFunction();
export const HOOK_FUNCTION = hookFunction();

/** The managed netlify.toml block. A client repo has no build step: Node strips types at runtime. */
export function tomlBlock(layout: PackageLayout = CHECKOUT_LAYOUT): string[] {
  return [
    TOML_BEGIN,
    ...(layout.asDependency ? [] : ["[build]", '  command = "npm run build"']),
    "[functions]",
    `  directory = "${FUNCTIONS_DIR}"`,
    `  included_files = [${layout.bundleFiles.map((f) => JSON.stringify(f)).join(", ")}]`,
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

export function netlifyPlan(
  config: ArtemisConfig,
  jobs: Iterable<JobDefinition>,
  opts: { cwd: string; now: Date; currentToml?: string; uninstall: boolean; layout?: PackageLayout },
): InstallPlan {
  const layout = opts.layout ?? CHECKOUT_LAYOUT;
  const plan = emptyPlan();
  const entries = scheduledEntries(config, jobs, { hostedOnly: true });
  const files: { path: string; content: string }[] = entries.map((e) => ({
    path: join(opts.cwd, FUNCTIONS_DIR, `artemis-${e.name}.mjs`),
    content: scheduledFunction(e.name, toCron(shiftSchedule(e.schedule, config.timezone, "UTC", opts.now)), layout),
  }));
  files.push({ path: join(opts.cwd, FUNCTIONS_DIR, "artemis-run-background.mjs"), content: backgroundFunction(layout) });
  files.push({ path: join(opts.cwd, FUNCTIONS_DIR, "artemis-deploy-hook.mjs"), content: hookFunction(layout) });
  if (opts.uninstall) {
    plan.removes.push(...files.map((f) => f.path));
  } else {
    plan.writes.push(...files);
    plan.notes.push("set ARTEMIS_RUN_SECRET in Netlify; the background function rejects unsigned calls");
    if (config.timezone !== "UTC") plan.notes.push(`times converted from ${config.timezone} to UTC; re-run install when daylight saving changes the offset`);
    for (const job of jobs) if (job.schedule && !job.hosted) plan.notes.push(`${job.name} has hosted: false and runs on local or Railway, not Netlify`);
  }
  plan.writes.push({ path: join(opts.cwd, "netlify.toml"), content: mergeToml(opts.currentToml ?? "", opts.uninstall ? null : tomlBlock(layout)) });
  return plan;
}
