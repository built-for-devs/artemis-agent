// Loads job files from jobs/ (or dist/jobs when built).
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigError } from "./errors.ts";
import type { JobDefinition } from "./job.ts";
import { isCompiled, jobsDir } from "./paths.ts";

export async function loadJobs(dir: string = jobsDir()): Promise<Map<string, JobDefinition>> {
  const ext = isCompiled() && dir.includes("dist") ? ".js" : ".ts";
  const files = (await readdir(dir)).filter((f) => f.endsWith(ext) && !f.endsWith(".d.ts")).sort();
  const jobs = new Map<string, JobDefinition>();
  for (const file of files) {
    const mod = (await import(pathToFileURL(join(dir, file)).href)) as { default?: JobDefinition };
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
