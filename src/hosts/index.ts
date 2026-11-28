// `artemis schedule install`: builds the plan for the configured host and applies it
// (or prints it with --dry-run). The only command that writes outside runs/.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { ArtemisConfig } from "../config.ts";
import type { JobDefinition } from "../job.ts";
import { cronPlan, launchdPlan, readCrontab, type CrontabList, type LocalEnv } from "./local/install.ts";
import { netlifyPlan } from "./netlify/install.ts";
import { applyPlan, describePlan, emptyPlan, scheduledEntries, type ApplyIO, type InstallPlan } from "./plan.ts";
import { vercelPlan } from "./vercel/install.ts";

export interface ScheduleOptions {
  dryRun: boolean;
  uninstall: boolean;
  cwd?: string;
  now?: Date;
  platform?: NodeJS.Platform;
  local?: Partial<LocalEnv>;
  io?: ApplyIO;
  /** Replaces `crontab -l` (tests). */
  crontabList?: CrontabList;
}

function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function buildPlan(config: ArtemisConfig, jobs: JobDefinition[], opts: ScheduleOptions): InstallPlan {
  const cwd = opts.cwd ?? process.cwd();
  const now = opts.now ?? new Date();
  switch (config.host) {
    case "local": {
      const platform = opts.platform ?? process.platform;
      const env: LocalEnv = {
        home: homedir(),
        cwd,
        uid: userInfo().uid,
        shell: process.env["SHELL"] ?? "/bin/sh",
        machineTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        now,
        ...opts.local,
      };
      if (platform === "darwin") return launchdPlan(config, jobs, env, opts.uninstall);
      const currentCrontab = env.currentCrontab ?? readCrontab(opts.crontabList ?? (() => execFileSync("crontab", ["-l"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })));
      return cronPlan(config, jobs, { ...env, currentCrontab }, opts.uninstall);
    }
    case "vercel": {
      const current = readIfExists(join(cwd, "vercel.json"));
      return vercelPlan(config, jobs, { cwd, now, uninstall: opts.uninstall, ...(current ? { current } : {}) });
    }
    case "netlify": {
      const currentToml = readIfExists(join(cwd, "netlify.toml"));
      return netlifyPlan(config, jobs, { cwd, now, uninstall: opts.uninstall, ...(currentToml ? { currentToml } : {}) });
    }
    case "railway": {
      const plan = emptyPlan();
      plan.notes.push("Railway runs the in-process scheduler: start command `node dist/src/hosts/railway/server.js`. Nothing is written.");
      for (const e of scheduledEntries(config, jobs)) plan.notes.push(`${e.name}: ${e.schedule.source} (${config.timezone})`);
      return plan;
    }
  }
}

export function installSchedule(config: ArtemisConfig, jobs: JobDefinition[], opts: ScheduleOptions): string {
  const plan = buildPlan(config, jobs, opts);
  if (opts.dryRun) return describePlan(plan);
  return applyPlan(plan, opts.io).join("\n");
}
