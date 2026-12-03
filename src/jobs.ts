// Loads job files: jobs/ (or dist/jobs when built) in the agent's checkout, or the client
// repo's jobs folder when the agent is installed as a package (see resolveJobsDir).
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ArtemisConfig } from "./config.ts";
import { ConfigError } from "./errors.ts";
import type { JobDefinition } from "./job.ts";
import { isCompiled, JOBS_DIR_ENV, resolveJobsDir } from "./paths.ts";
import { assertCanImport } from "./typescript.ts";

const JOB_FILE = /\.(?:m?ts|m?js)$/;
const DECLARATION = /\.d\.m?ts$/;

/** The jobs directory for a loaded config: ARTEMIS_JOBS_DIR, then `jobsDir`, then the default. */
export function jobsDirFor(config: Pick<ArtemisConfig, "jobsDir">): string {
  return resolveJobsDir({ configured: config.jobsDir });
}

/** Job files in a directory: TypeScript or JavaScript modules, never declaration files. */
export function jobFiles(names: string[]): string[] {
  return names.filter((f) => JOB_FILE.test(f) && !DECLARATION.test(f)).sort();
}

export async function loadJobs(dir: string = resolveJobsDir()): Promise<Map<string, JobDefinition>> {
  if (!existsSync(dir)) {
    throw new ConfigError(`no jobs folder at ${dir}; create it, or set ${JOBS_DIR_ENV} or jobsDir in the config`);
  }
  const files = jobFiles(await readdir(dir));
  const jobs = new Map<string, JobDefinition>();
  for (const file of files) {
    const path = join(dir, file);
    assertCanImport(path, { compiled: isCompiled() });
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
