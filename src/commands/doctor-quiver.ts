// doctor's Quiver checks: which kind of key this is (from the tools Quiver lists for it), the
// tools the loaded jobs need, and whether the workspace has the audiences and context sections
// the jobs read. Everything is read with the agent key; nothing is written.
import { errorMessage, QuiverToolError } from "../errors.ts";
import type { JobDefinition } from "../job.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { PERSONAL_KEY_TOOLS, READ_TOOLS, RUNNER_TOOLS, scopeWriteTools } from "../quiver/tools.ts";
import { pickAudience, READ_FIELDS } from "../runner/context.ts";
import type { SkillEntry } from "../skills/contract.ts";
import type { CheckSink } from "./doctor-checks.ts";

export const PERSONAL_KEY_MESSAGE = "This is a personal key. Create an Agent MCP key in Settings → API tokens (admins only).";

/** The first Quiver line: an Agent MCP key never lists the context-change or decision-answer tools. */
export function checkKeyKind(add: CheckSink, names: readonly string[]): void {
  const personal = PERSONAL_KEY_TOOLS.filter((t) => names.includes(t));
  if (personal.length > 0) {
    add("quiver", "key", "fail", `${PERSONAL_KEY_MESSAGE} With this key the agent acts as you and could answer its own decisions (it can see ${personal.join(", ")}).`);
    return;
  }
  add("quiver", "key", "ok", `Agent MCP key: ${names.length} tools, and it can't change context or answer decisions, as it should be`);
}

const list = (items: readonly string[]): string => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/** Tools the runner always needs (FAIL), the write tools each job's scopes need (FAIL), read tools (WARN). */
export function checkJobTools(add: CheckSink, names: readonly string[], jobs: readonly JobDefinition[]): void {
  const has = (t: string): boolean => names.includes(t);
  let problems = 0;
  const runner = RUNNER_TOOLS.filter((t) => !has(t));
  if (runner.length > 0) {
    problems += 1;
    add("quiver", "tools the jobs need", "fail", `Quiver doesn't offer ${list(runner)}, which the runner needs for every job and for carry-out. No job can run. Check that QUIVER_MCP_URL is your workspace's MCP endpoint, then ask Built for Devs.`);
  }
  for (const job of jobs) {
    const missing = job.tools.flatMap((scope) => scopeWriteTools(scope).filter((t) => !has(t)).map((t) => ({ scope, tool: t })));
    if (missing.length === 0) continue;
    problems += 1;
    if (missing.some((m) => m.scope === "quiver.memory")) {
      add("quiver", "tools the jobs need", "fail", `${job.name} saves memories (quiver.memory), but Agent MCP keys can't. Remove quiver.memory from the job's tools.`);
    }
    const rest = missing.filter((m) => m.scope !== "quiver.memory");
    if (rest.length === 0) continue;
    const scopes = [...new Set(rest.map((m) => m.scope))];
    add("quiver", "tools the jobs need", "fail", `${job.name} needs ${list(rest.map((m) => m.tool))} (${scopes.join(", ")}), which this key can't use. Remove ${scopes.length > 1 ? "those tools" : "that tool"} from the job, or update Quiver.`);
  }
  if (jobs.some((j) => j.tools.includes("quiver.read"))) {
    const reads = READ_TOOLS.filter((t) => !has(t));
    if (reads.length > 0) {
      problems += 1;
      add("quiver", "tools the jobs read", "warn", `Quiver doesn't offer ${list(reads)}. Jobs run without that data; nothing to do unless you need it.`);
    }
  }
  if (problems === 0) add("quiver", "tools the jobs need", "ok", jobs.length > 0 ? `all there for ${jobs.length} job${jobs.length === 1 ? "" : "s"}` : "all the tools carry-out needs are there");
}

/** Empty means a person has not filled it in: unset, null, blank, or an empty list or object. */
export function isEmptySection(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

/** customerLanguage → customer language. */
const words = (field: string): string => field.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

/** The sections a skill reads, from list_skills (`reads`), or undefined when Quiver does not say. */
export function readsOf(entry: SkillEntry | undefined): string[] | undefined {
  const raw = entry?.["reads"];
  if (Array.isArray(raw)) return raw.filter((r): r is string => typeof r === "string");
  if (typeof raw === "string") return raw.split(",").map((r) => r.trim()).filter(Boolean);
  return undefined;
}

/** Quiver's answer when a workspace has never saved a context version. */
const NO_CONTEXT = /no (active )?context|complete onboarding/i;

/** Each job's audience exists in the workspace, and the sections its skill reads are filled in. */
export async function checkWorkspace(add: CheckSink, quiver: QuiverClient, jobs: readonly JobDefinition[], skills: ReadonlyMap<string, SkillEntry>): Promise<void> {
  if (jobs.length === 0) return;
  let context: Record<string, unknown>;
  try {
    context = await quiver.getContext();
  } catch (err) {
    if (err instanceof QuiverToolError && NO_CONTEXT.test(err.message)) {
      add("context", "marketing context", "fail", "Quiver has no marketing context yet, and every job reads it. Finish onboarding in Quiver, then run doctor again.");
    } else add("context", "marketing context", "warn", `couldn't read the marketing context: ${errorMessage(err)}. Jobs may still run; run doctor again later.`);
    return;
  }
  let problems = 0;
  for (const job of jobs) {
    if (!job.audience) continue;
    const picked = pickAudience(context, job.audience);
    if (picked && !picked.note) continue;
    problems += 1;
    const fallback = picked ? "The job will use your ICP definition instead" : "The job will run without an audience";
    add("context", "job audiences", "warn", `${job.name} writes for audience '${job.audience}', which this workspace doesn't have. ${fallback}. Add it in Quiver → Context, or change the job's audience.`);
  }
  let known = 0;
  for (const job of jobs) {
    const reads = readsOf(skills.get(job.skill));
    if (!reads) continue;
    known += 1;
    const empty = reads.flatMap((r) => READ_FIELDS[r] ?? [r]).filter((f) => isEmptySection(context[f]));
    if (empty.length === 0) continue;
    problems += 1;
    const sections = list([...new Set(empty)].map(words));
    add("context", "sections the jobs read", "warn", `${job.name} reads ${sections}, ${empty.length === 1 ? "which is" : "which are"} empty in Quiver. The job runs, but its output will be thinner. Fill ${empty.length === 1 ? "it" : "them"} in under Quiver → Context.`);
  }
  if (problems > 0) return;
  add("context", "marketing context", "ok", known > 0 ? "every audience and section the jobs read is filled in" : "readable; audiences the jobs name exist (Quiver doesn't say which sections each skill reads, so those weren't checked)");
}

