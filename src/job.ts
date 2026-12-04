// defineJob: a job file is a thin pointer to an Artemis skill plus schedule, tools and limits.
import { z } from "zod";
import type { ArtemisConfig } from "./config.ts";
import { ConfigError } from "./errors.ts";
import { repoReadConflicts } from "./scope-rules.ts";
import type { QuiverClient } from "./quiver/client.ts";
import { parseSchedule } from "./triggers/schedule.ts";

export interface JobContext {
  now: Date;
  timezone: string;
  config: ArtemisConfig;
  audience: string | undefined;
  /** Inputs passed by a trigger (webhook payload) or by carry-out (a decision's answer). */
  inputs: Record<string, unknown>;
  quiver: QuiverClient;
}

/**
 * What pre() returns: facts added to the prompt. Two keys are read by the runner:
 * `skip` (a reason; the run finishes silently with nothing produced) and
 * `markSeen` (dedupe keys written to Quiver only after the run succeeds).
 */
export interface PreResult {
  skip?: string;
  markSeen?: { source: string; keys: string[] }[];
  [fact: string]: unknown;
}

export interface JobDefinition {
  name: string;
  skill: string;
  audience?: string;
  /** Schedule string; omitted for jobs that only run from a trigger or carry-out. */
  schedule?: string;
  /** Extra trigger: "deploy" runs the job from /api/hooks/deploy. */
  webhook?: "deploy";
  tools: string[];
  timeoutSec: number;
  /** False keeps the job off serverless hosts (long runs); it runs only on local or Railway. */
  hosted: boolean;
  pre?: (ctx: JobContext) => PreResult | Promise<PreResult>;
}

const JobSchema = z.object({
  name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "job names are kebab-case"),
  skill: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "skill names are kebab-case"),
  audience: z.string().min(1).optional(),
  schedule: z.string().min(1).optional(),
  webhook: z.literal("deploy").optional(),
  tools: z.array(z.string().regex(/^[a-zA-Z]+\.[a-zA-Z]+$/, "tools are scope.action, e.g. quiver.read")).min(1),
  timeoutSec: z.number().int().min(30).max(3600),
  hosted: z.boolean(),
  pre: z.function().optional(),
});

export function defineJob(def: JobDefinition): JobDefinition {
  const parsed = JobSchema.safeParse(def);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new ConfigError(`job ${def.name ?? "(unnamed)"} is invalid: ${issues}`);
  }
  const conflicts = repoReadConflicts(def.tools);
  if (conflicts.length > 0) {
    throw new ConfigError(
      `job ${def.name}: repo.read can't be combined with ${conflicts.join(", ")}. Those tools send text to outside services, and a job that reads your repos must not. Split it into two jobs.`,
    );
  }
  if (def.schedule) parseSchedule(def.schedule);
  if (!def.schedule && !def.webhook) {
    throw new ConfigError(`job ${def.name} needs a schedule or a webhook trigger`);
  }
  return Object.freeze({ ...def, tools: [...def.tools] });
}
