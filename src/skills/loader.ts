// Reads plugin skills from the artemis-plugin package (npm git dependency) or a local
// checkout named by ARTEMIS_SKILLS_DIR, and exposes each skill's metadata contract.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, normalize, resolve, sep } from "node:path";
import matter from "gray-matter";
import { ConfigError } from "../errors.ts";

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

export interface Skill {
  name: string;
  description: string;
  contract: SkillContract;
  body: string;
  dir: string;
}

export interface Adapter {
  name: string;
  description: string;
  category: string;
  tool: string;
  operations: string[];
  connector: string;
  body: string;
  dir: string;
}

export interface PluginPaths {
  skills: string;
  adapters: string;
}

/** Resolves where skills and adapters live. ARTEMIS_SKILLS_DIR wins over the installed package. */
export function resolvePluginPaths(override: string | undefined = process.env["ARTEMIS_SKILLS_DIR"]): PluginPaths {
  if (override) {
    const root = resolve(override);
    if (existsSync(join(root, "skills"))) return { skills: join(root, "skills"), adapters: join(root, "adapters") };
    return { skills: root, adapters: join(dirname(root), "adapters") };
  }
  try {
    const pkg = createRequire(import.meta.url).resolve("artemis-plugin/package.json");
    const root = dirname(pkg);
    return { skills: join(root, "skills"), adapters: join(root, "adapters") };
  } catch (err) {
    throw new ConfigError("artemis-plugin is not installed. Run npm install, or set ARTEMIS_SKILLS_DIR to a plugin checkout.", {
      cause: err,
    });
  }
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
    adapters: splitList(m["artemis-adapters"]).map((a) => {
      const optional = /\(optional[^)]*\)/i.test(a);
      return { name: a.replace(/\(.*?\)/g, "").trim(), optional };
    }),
    outputType: outputType === "" || outputType.toLowerCase() === "none" ? null : outputType,
    public: String(m["artemis-public"] ?? "false").trim().toLowerCase() === "true",
    decision,
  };
  if (typeof m["artemis-source"] === "string") contract.source = m["artemis-source"] as string;
  if (typeof m["artemis-license"] === "string") contract.license = m["artemis-license"] as string;
  return contract;
}

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export async function loadSkill(name: string, paths: PluginPaths = resolvePluginPaths()): Promise<Skill> {
  if (!NAME.test(name)) throw new ConfigError(`skill name "${name}" is not kebab-case`);
  const dir = join(paths.skills, name);
  const file = join(dir, "SKILL.md");
  if (!existsSync(file)) throw new ConfigError(`skill ${name} not found at ${file}`);
  const parsed = matter(await readFile(file, "utf8"));
  const data = parsed.data as Record<string, unknown>;
  if (data["name"] !== name) throw new ConfigError(`skill ${name}: frontmatter name is "${String(data["name"])}"`);
  return {
    name,
    description: typeof data["description"] === "string" ? data["description"] : "",
    contract: parseContract(data["metadata"]),
    body: parsed.content.trim(),
    dir,
  };
}

export async function loadAdapter(name: string, paths: PluginPaths = resolvePluginPaths()): Promise<Adapter> {
  if (!NAME.test(name)) throw new ConfigError(`adapter name "${name}" is not kebab-case`);
  const dir = join(paths.adapters, name);
  const file = join(dir, "SKILL.md");
  if (!existsSync(file)) throw new ConfigError(`adapter ${name} not found at ${file}`);
  const parsed = matter(await readFile(file, "utf8"));
  const data = parsed.data as Record<string, unknown>;
  const meta = (data["metadata"] ?? {}) as Record<string, unknown>;
  return {
    name,
    description: typeof data["description"] === "string" ? data["description"] : "",
    category: String(meta["artemis-adapter-category"] ?? ""),
    tool: String(meta["artemis-adapter-tool"] ?? ""),
    operations: splitList(meta["artemis-adapter-operations"]),
    connector: String(meta["artemis-adapter-connector"] ?? ""),
    body: parsed.content.trim(),
    dir,
  };
}

/** Skill folders that hold a SKILL.md (the _template folder holds SKILL.template.md and is skipped). */
export async function listSkills(paths: PluginPaths = resolvePluginPaths()): Promise<string[]> {
  const entries = await readdir(paths.skills, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && NAME.test(e.name) && existsSync(join(paths.skills, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
}

export async function listAdapters(paths: PluginPaths = resolvePluginPaths()): Promise<string[]> {
  if (!existsSync(paths.adapters)) return [];
  const entries = await readdir(paths.adapters, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && NAME.test(e.name) && existsSync(join(paths.adapters, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
}

/** Reads a file under a skill's folder (references/, evals/). Refuses paths that leave the folder. */
export async function readSkillFile(skill: Skill, relative: string): Promise<string> {
  const target = normalize(join(skill.dir, relative));
  if (!target.startsWith(skill.dir + sep)) throw new ConfigError(`refusing to read ${relative} outside ${skill.name}`);
  return readFile(target, "utf8");
}

export async function listSkillReferences(skill: Skill): Promise<string[]> {
  const dir = join(skill.dir, "references");
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
}
