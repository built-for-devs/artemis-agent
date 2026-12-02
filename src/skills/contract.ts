// The skill tools' contract on Quiver's MCP (list_skills, get_skill), validated at the
// boundary, and the Artemis skill frontmatter contract parsed from a SKILL.md.
import matter from "gray-matter";
import { z } from "zod";

export const SKILL_HOSTS = ["claude-app", "scheduled", "runner"] as const;
export type SkillHost = (typeof SKILL_HOSTS)[number];
export type SkillKind = "skill" | "adapter";
export type ListKind = SkillKind | "all";

/** Above this many characters, get_skill moves the rubric and example out to resources. */
export const PAYLOAD_BUDGET = 120_000;

export const SkillEntrySchema = z
  .object({
    name: z.string().min(1),
    kind: z.enum(["skill", "adapter"]),
    description: z.string().default(""),
    output_type: z.string().nullable().default(null),
    adapters: z.array(z.string()).default([]),
    needs_connector: z.array(z.string()).default([]),
    installed: z.boolean().default(false),
  })
  .loose();
export type SkillEntry = z.infer<typeof SkillEntrySchema>;

export const ListSkillsSchema = z.object({ catalog_version: z.string(), skills: z.array(SkillEntrySchema) }).loose();
export type ListSkillsResult = z.infer<typeof ListSkillsSchema>;

export const ResourceSchema = z.object({ uri: z.string().min(1), kind: z.enum(["rubric", "example", "reference"]) }).loose();
export type SkillResource = z.infer<typeof ResourceSchema>;

export const RubricPayloadSchema = z
  .object({ source: z.enum(["workspace", "shipped"]), output_type: z.string().nullable().default(null), content: z.unknown() })
  .loose();
export type RubricPayload = z.infer<typeof RubricPayloadSchema>;

export const GetSkillSchema = z
  .object({
    name: z.string().min(1),
    kind: z.enum(["skill", "adapter"]),
    catalog_version: z.string(),
    run_id: z.string().nullable().default(null),
    conventions: z.string().default(""),
    skill: z.string(),
    template: z.string().nullable().default(null),
    rubric: RubricPayloadSchema.nullable().default(null),
    example: z.string().nullable().default(null),
    adapters: z.array(z.object({ name: z.string(), content: z.string() }).loose()).default([]),
    resources: z.array(ResourceSchema).default([]),
    quiver_tools: z.array(z.string()).default([]),
    expired_run_ids: z.array(z.string()).default([]),
    /** Set when a runner run was refused; run_id is then null. */
    refused: z.object({ reason: z.string() }).loose().nullish(),
  })
  .loose();
export type GetSkillResult = z.infer<typeof GetSkillSchema>;

export type RunSchedule = "daily" | "weekly" | "other";

export interface GetSkillOptions {
  audience?: string;
  host?: SkillHost;
  /** The run's name (the job); Quiver defaults it to the skill name. */
  job?: string;
  timeoutSec?: number;
  schedule?: RunSchedule;
  /** Runner only: overrides the once-a-day refusal, as run_started's force does. */
  force?: boolean;
}

export interface ListSkillsOptions {
  kind?: ListKind;
  filter?: string;
}

export const DECISION_KINDS = ["yes_no", "pick_one", "answer", "yes_with_changes", "per-item yes_no", "none"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export interface AdapterNeed {
  name: string;
  optional: boolean;
}

export interface SkillContract {
  inputs: string[];
  reads: string[];
  pulls: string[];
  writes: string[];
  adapters: AdapterNeed[];
  outputType: string | null;
  public: boolean;
  decision: DecisionKind;
  source?: string;
  license?: string;
}

/** Splits a comma-separated contract string. "none" and empty strings become an empty list. */
export function splitList(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "none") return [];
  return splitTopLevel(trimmed)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.toLowerCase() !== "none");
}

// Commas inside parentheses ("week range (default the last full Monday, Sunday)") do not split.
function splitTopLevel(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

export function parseContract(metadata: unknown): SkillContract {
  const m = (typeof metadata === "object" && metadata !== null ? metadata : {}) as Record<string, unknown>;
  const decisionRaw = typeof m["artemis-decision"] === "string" ? (m["artemis-decision"] as string).trim() : "none";
  const decision = (DECISION_KINDS as readonly string[]).includes(decisionRaw) ? (decisionRaw as DecisionKind) : "none";
  const outputType = typeof m["artemis-output-type"] === "string" ? (m["artemis-output-type"] as string).trim() : "none";
  const contract: SkillContract = {
    inputs: splitList(m["artemis-inputs"]),
    reads: splitList(m["artemis-reads"]),
    pulls: splitList(m["artemis-pulls"]),
    writes: splitList(m["artemis-writes"]),
    adapters: splitList(m["artemis-adapters"]).map((a) => ({ name: a.replace(/\(.*?\)/g, "").trim(), optional: /\(optional[^)]*\)/i.test(a) })),
    outputType: outputType === "" || outputType.toLowerCase() === "none" ? null : outputType,
    public: String(m["artemis-public"] ?? "false").trim().toLowerCase() === "true",
    decision,
  };
  if (typeof m["artemis-source"] === "string") contract.source = m["artemis-source"] as string;
  if (typeof m["artemis-license"] === "string") contract.license = m["artemis-license"] as string;
  return contract;
}

export interface ParsedSkillFile {
  name: string | null;
  description: string;
  metadata: Record<string, unknown>;
  body: string;
}

/** Splits a SKILL.md into frontmatter fields and body. Text without frontmatter is all body. */
export function parseSkillFile(text: string): ParsedSkillFile {
  const parsed = matter(text);
  const data = parsed.data as Record<string, unknown>;
  const meta = data["metadata"];
  return {
    name: typeof data["name"] === "string" ? data["name"] : null,
    description: typeof data["description"] === "string" ? data["description"] : "",
    metadata: typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : {},
    body: parsed.content.trim(),
  };
}

/** Edit distance, for the "did you mean" names on an unknown skill. */
export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/** The three names closest to an unknown one. */
export function closestNames(name: string, names: readonly string[], count = 3): string[] {
  return [...names]
    .map((n) => ({ n, d: editDistance(name, n) - (n.includes(name) || name.includes(n) ? 2 : 0) }))
    .sort((x, y) => x.d - y.d || x.n.localeCompare(y.n))
    .slice(0, count)
    .map((x) => x.n);
}
