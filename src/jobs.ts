// Loads job files: jobs/ (or dist/jobs when built) in the agent's checkout, or the client
// repo's jobs folder when the agent is installed as a package (see resolveJobsDir).
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ArtemisConfig } from "./config.ts";
import { ConfigError } from "./errors.ts";
import type { JobDefinition } from "./job.ts";
import { isCompiled, JOBS_DIR_ENV, resolveJobsDir } from "./paths.ts";
import { assertCanImport, quietTypeStrippingWarning } from "./typescript.ts";

const JOB_FILE = /\.(?:m?ts|m?js)$/;
const DECLARATION = /\.d\.m?ts$/;
const TEST_FILE = /\.(?:test|spec)\./;

/** The jobs directory for a loaded config: ARTEMIS_JOBS_DIR, then `jobsDir`, then the default. */
export function jobsDirFor(config: Pick<ArtemisConfig, "jobsDir">): string {
  return resolveJobsDir({ configured: config.jobsDir });
}

/**
 * Whether a file name in the jobs folder is a job. A job file is a `.ts`, `.mts`, `.js` or
 * `.mjs` module. Skipped: names starting with `_` or `.` (helpers the jobs import), test
 * files (`*.test.*`, `*.spec.*`) and declaration files (`*.d.ts`, `*.d.mts`).
 */
export function isJobFileName(name: string): boolean {
  if (name.startsWith("_") || name.startsWith(".")) return false;
  return JOB_FILE.test(name) && !DECLARATION.test(name) && !TEST_FILE.test(name);
}

/** The job files in `dir`, sorted: regular files (or links to them) whose names pass isJobFileName. */
export async function jobFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!isJobFileName(entry.name)) continue;
    if (entry.isFile() || (entry.isSymbolicLink() && (await stat(join(dir, entry.name)).catch(() => undefined))?.isFile())) files.push(entry.name);
  }
  return files.sort();
}

export async function loadJobs(dir: string = resolveJobsDir()): Promise<Map<string, JobDefinition>> {
  if (!existsSync(dir)) {
    throw new ConfigError(`no jobs folder at ${dir}; create it, or set ${JOBS_DIR_ENV} or jobsDir in the config`);
  }
  const files = await jobFiles(dir);
  const jobs = new Map<string, JobDefinition>();
  for (const file of files) {
    const path = join(dir, file);
    assertCanImport(path, { compiled: isCompiled() });
    quietTypeStrippingWarning(path);
    const mod = (await import(pathToFileURL(path).href)) as { default?: JobDefinition };
    const job = mod.default;
    if (!job?.name) throw new ConfigError(`${file} does not export a job made with defineJob`);
    if (jobs.has(job.name)) throw new ConfigError(`two job files are named ${job.name}`);
    jobs.set(job.name, job);
  }
  return jobs;
}

export async function getJob(name: string, dir?: string): Promise<JobDefinition> {
  const jobs = await loadJobs(dir);
  const job = jobs.get(name);
  if (!job) throw new ConfigError(`no job named ${name}; jobs: ${[...jobs.keys()].join(", ")}`);
  return job;
}
