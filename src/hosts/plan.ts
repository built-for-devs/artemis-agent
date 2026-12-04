// What `artemis schedule install` writes, as a plan of files and commands, so --dry-run
// can print exactly what a real install does.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { evenIntervalAtLeast } from "../carryout/interval.ts";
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

/** How the agent is installed in the folder `schedule install` runs from. */
export interface PackageLayout {
  /** True in a client repo that installs artemis-agent as a package; false in the agent's own checkout. */
  asDependency: boolean;
  /**
   * Files a bundled function (Vercel, Netlify) must carry besides what its static imports
   * trace, relative to the working directory: dist/ in the checkout; the config, the jobs
   * folder and the installed package in a client repo, since both are loaded by dynamic import.
   */
  bundleFiles: string[];
  /** The installed package, relative to the working directory (client repo only). */
  packagePath?: string;
  /** The installed package's CLI, absolute (client repo only). */
  cli?: string;
}

export const PACKAGE_DIR = "node_modules/artemis-agent";
export const CHECKOUT_LAYOUT: PackageLayout = Object.freeze({ asDependency: false, bundleFiles: ["dist/**"] }) as PackageLayout;

/** A path relative to `cwd` with forward slashes, or undefined when it lies outside `cwd`. */
export function insideCwd(cwd: string, path: string): string | undefined {
  const rel = relative(cwd, path).split("\\").join("/");
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel;
}

/**
 * The layout for a client repo. The config file, the jobs folder and the installed package
 * must sit inside the repo to be deployed with it; anything outside (a package hoisted to a
 * workspace root, say) is left out of the bundle and named in `notes`.
 */
export function dependencyLayout(cwd: string, paths: { configFile: string; jobsDir: string; packageDir: string }): { layout: PackageLayout; notes: string[] } {
  const notes: string[] = [];
  const bundleFiles: string[] = [];
  const outside = (path: string, what: string): void => {
    notes.push(`${path} is outside ${cwd}, so hosted functions cannot load ${what}; keep it inside the repo`);
  };
  const config = insideCwd(cwd, paths.configFile);
  if (config) bundleFiles.push(config);
  else outside(paths.configFile, "it");
  const jobs = insideCwd(cwd, paths.jobsDir);
  if (jobs) bundleFiles.push(`${jobs}/**`);
  else outside(paths.jobsDir, "its jobs");
  const pkg = insideCwd(cwd, paths.packageDir);
  if (pkg) bundleFiles.push(`${pkg}/**`);
  else outside(paths.packageDir, "the agent");
  const cli = join(paths.packageDir, "dist", "src", "cli.js");
  return { layout: { asDependency: true, bundleFiles, packagePath: pkg ?? PACKAGE_DIR, cli }, notes };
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
  // Rounded up to an even cron interval, so cycles are evenly spaced and each lock ends first.
  const every = evenIntervalAtLeast(config.carryout.everyMinutes);
  out.push({ name: "carryout", schedule: { kind: "interval", minutes: every, source: `every ${every}m` }, args: ["carryout"] });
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
