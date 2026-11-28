// What `artemis schedule install` writes, as a plan of files and commands, so --dry-run
// can print exactly what a real install does.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";
import type { ArtemisConfig } from "../config.ts";
import type { JobDefinition } from "../job.ts";
import { parseSchedule, type Schedule } from "../triggers/schedule.ts";

export interface FileWrite {
  path: string;
  content: string;
}

export interface Command {
  cmd: string;
  args: string[];
  /** Passed on stdin (crontab -). */
  input?: string;
  /** Failure is reported, not fatal (launchctl bootout of a job that is not loaded). */
  optional?: boolean;
}

export interface InstallPlan {
  /** Directories created first (runs/ for launchd and cron output). */
  mkdirs: string[];
  writes: FileWrite[];
  removes: string[];
  commands: Command[];
  notes: string[];
}

export interface ScheduledEntry {
  name: string;
  schedule: Schedule;
  /** CLI arguments after `artemis`. */
  args: string[];
}

/** Every scheduled thing: each job with a schedule, plus carry-out. */
export function scheduledEntries(config: ArtemisConfig, jobs: Iterable<JobDefinition>, opts: { hostedOnly?: boolean } = {}): ScheduledEntry[] {
  const out: ScheduledEntry[] = [];
  for (const job of jobs) {
    if (!job.schedule) continue;
    if (opts.hostedOnly && !job.hosted) continue;
    out.push({ name: job.name, schedule: parseSchedule(job.schedule), args: ["run", job.name] });
  }
  out.push({ name: "carryout", schedule: { kind: "interval", minutes: config.carryout.everyMinutes, source: `every ${config.carryout.everyMinutes}m` }, args: ["carryout"] });
  return out;
}

export function emptyPlan(): InstallPlan {
  return { mkdirs: [], writes: [], removes: [], commands: [], notes: [] };
}

export function describePlan(plan: InstallPlan): string {
  const lines: string[] = [];
  for (const d of plan.mkdirs) lines.push(`mkdir ${d}`);
  for (const w of plan.writes) lines.push(`write ${w.path}\n${w.content.trimEnd()}\n`);
  for (const r of plan.removes) lines.push(`remove ${r}`);
  for (const c of plan.commands) lines.push(`run ${c.cmd} ${c.args.join(" ")}${c.input ? `\n${c.input.trimEnd()}` : ""}`);
  for (const n of plan.notes) lines.push(`note: ${n}`);
  return lines.join("\n");
}

export interface ApplyIO {
  mkdir: (path: string) => void;
  write: (path: string, content: string) => void;
  remove: (path: string) => void;
  exec: (cmd: string, args: string[], input?: string) => void;
}

export const realIO: ApplyIO = {
  mkdir: (path) => {
    mkdirSync(path, { recursive: true });
  },
  write: (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  },
  remove: (path) => {
    if (existsSync(path)) rmSync(path);
  },
  exec: (cmd, args, input) => {
    execFileSync(cmd, args, { input, stdio: input ? ["pipe", "inherit", "inherit"] : "inherit" });
  },
};

export function applyPlan(plan: InstallPlan, io: ApplyIO = realIO): string[] {
  const report: string[] = [];
  for (const dir of plan.mkdirs) {
    io.mkdir(dir);
    report.push(`created ${dir}`);
  }
  for (const path of plan.removes) {
    io.remove(path);
    report.push(`removed ${path}`);
  }
  for (const w of plan.writes) {
    io.write(w.path, w.content);
    report.push(`wrote ${w.path}`);
  }
  for (const c of plan.commands) {
    try {
      io.exec(c.cmd, c.args, c.input);
      report.push(`ran ${c.cmd} ${c.args.join(" ")}`);
    } catch (err) {
      if (!c.optional) throw err;
      report.push(`skipped ${c.cmd} ${c.args.join(" ")}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return [...report, ...plan.notes.map((n) => `note: ${n}`)];
}
