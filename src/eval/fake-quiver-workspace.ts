// The workspace the fake Quiver serves: one JSON file per store in a fixture directory
// (fixtures/workspace/), an optional per-eval overlay merged over it, and the catalog's shipped
// rubrics loaded as workspace rubrics. Rows are stored in Quiver Hosted's own shapes (Prisma
// field names) so the tools can return them the way the real server does.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseRubricMarkdown } from "../scoring/rubric.ts";

type Row = Record<string, unknown>;

export interface WorkspaceSettings {
  /** Tools the server does not list (an older connector, a tool turned off). */
  removeTools?: string[];
  /** Tool name → error text the tool returns instead of its result. */
  toolFailures?: Record<string, string>;
  /** get_this_week section names whose read failed (Quiver Hosted's `unavailable`). */
  thisWeekUnavailable?: string[];
  /** Output types whose rubric the workspace has not saved. */
  removeRubrics?: string[];
  /** The person behind the key (default user_tessa, a member). */
  person?: string;
  /** The session holds the agent key: no person, so scope "me" and answering decisions are refused. */
  agentKey?: boolean;
  notifications?: Row;
  competitiveIntel?: Row;
  /** The workspace's app origin for `url` links on results (default https://relaywire.quivergtm.dev). */
  appOrigin?: string;
}

export interface Workspace {
  context: Row;
  contextHistory: Row[];
  research: Row[];
  rubrics: Row[];
  competitors: Row[];
  artifacts: Row[];
  campaigns: Row[];
  content: Row[];
  tasks: Row[];
  memories: Row[];
  decisions: Row[];
  runs: Row[];
  jobs: Row[];
  metrics: Row[];
  visibilityRuns: Row[];
  aeoAudits: Row[];
  performanceLogs: Row[];
  sessions: Row[];
  integrations: Row;
  settings: WorkspaceSettings;
}

const LIST_FILES = {
  contextHistory: "context-history.json",
  research: "research.json",
  rubrics: "rubrics.json",
  competitors: "competitors.json",
  artifacts: "artifacts.json",
  campaigns: "campaigns.json",
  content: "content.json",
  tasks: "tasks.json",
  memories: "memories.json",
  decisions: "decisions.json",
  runs: "runs.json",
  jobs: "jobs.json",
  metrics: "metrics.json",
  visibilityRuns: "visibility-runs.json",
  aeoAudits: "aeo-audits.json",
  performanceLogs: "performance-logs.json",
  sessions: "sessions.json",
} as const;

/** Who the key belongs to: a person's id, or null for the agent key. */
export function personOf(settings: WorkspaceSettings): string | null {
  return settings.agentKey ? null : (settings.person ?? "user_tessa");
}

export function emptyWorkspace(): Workspace {
  return {
    context: {},
    contextHistory: [],
    research: [],
    rubrics: [],
    competitors: [],
    artifacts: [],
    campaigns: [],
    content: [],
    tasks: [],
    memories: [],
    decisions: [],
    runs: [],
    jobs: [],
    metrics: [],
    visibilityRuns: [],
    aeoAudits: [],
    performanceLogs: [],
    sessions: [],
    integrations: {},
    settings: {},
  };
}

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (err) {
    throw new Error(`fixture ${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function loadFixtureWorkspace(dir: string): Workspace {
  const ws = emptyWorkspace();
  ws.context = readJson(join(dir, "context.json"), {});
  for (const [key, file] of Object.entries(LIST_FILES)) {
    (ws as unknown as Record<string, Row[]>)[key] = readJson(join(dir, file), []);
  }
  ws.integrations = readJson(join(dir, "integrations.json"), {});
  ws.settings = readJson(join(dir, "settings.json"), {});
  return ws;
}

/** A whole workspace written as one JSON object (what the dev harness hands the stdio server). */
export function loadWorkspaceFile(file: string): Workspace {
  return mergeOverlay(emptyWorkspace(), readJson<Row>(file, {}));
}

function isPlainObject(v: unknown): v is Row {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return structuredClone(over);
  const out: Row = { ...structuredClone(base) };
  for (const [key, v] of Object.entries(over)) {
    if (key.endsWith("+")) {
      const k = key.slice(0, -1);
      const have = Array.isArray(out[k]) ? (out[k] as unknown[]) : [];
      out[k] = [...have, ...(Array.isArray(v) ? structuredClone(v) : [structuredClone(v)])];
    } else if (v === null) {
      delete out[key];
    } else {
      out[key] = key in out ? deepMerge(out[key], v) : structuredClone(v);
    }
  }
  return out;
}

/**
 * An overlay merged over a workspace, returning a new workspace. Objects merge key by key;
 * arrays and scalars replace, so an overlay's `decisions` is the whole decisions list and
 * `context.audiences` the whole audiences list. A key ending in "+" appends to the list
 * (`"research+": [...]`), and a null value removes the key (`"integrations": { "crm": null }`;
 * `"context": null` leaves a workspace with no context).
 */
export function mergeOverlay(ws: Workspace, overlay: Row): Workspace {
  return { ...emptyWorkspace(), ...(deepMerge(ws, overlay) as Partial<Workspace>) };
}

const GUIDE_KEYS = ["0", "2", "4", "5"] as const;

/** "- 0 = none\n- 2 = some" (or "0 none; 2 some") as Quiver's { "0", "2", "4", "5" }. */
export function guideObject(text: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  const parts = text.includes("\n") ? text.split("\n") : text.split(";");
  for (const raw of parts) {
    const m = /^\s*-?\s*([0245])\s*(?:=|:|-)?\s*(.+)$/.exec(raw.trim());
    if (m && m[1] && m[2]) out[m[1]] = m[2].trim();
  }
  return GUIDE_KEYS.every((k) => out[k]) ? out : null;
}

/** A rubric body in Quiver Hosted's stored shape (lib/artifacts/rubric.ts). Unknown forms pass through. */
export function normalizeRubric(raw: Row): Row {
  const dims = Array.isArray(raw["dimensions"]) ? (raw["dimensions"] as Row[]) : [];
  const audience = typeof raw["audience"] === "string" && raw["audience"] && raw["audience"] !== "any" ? String(raw["audience"]).toLowerCase() : null;
  return {
    ...raw,
    output_type: String(raw["output_type"] ?? ""),
    audience,
    dimensions: dims.map((d) => {
      const guide = isPlainObject(d["guide"]) ? d["guide"] : guideObject(String(d["score_guide"] ?? d["guide"] ?? ""));
      return { ...d, name: d["name"], scored: d["scored"] ?? d["what"], guide: guide ?? d["score_guide"] ?? d["guide"] ?? "", maps_to: d["maps_to"] ?? null };
    }),
    sure_yes: raw["sure_yes"] ?? [],
    sure_no: raw["sure_no"] ?? [],
    high: Number(raw["high"] ?? 8),
    low: Number(raw["low"] ?? 5),
    shape_prompt: String(raw["shape_prompt"] ?? ""),
    shipped: raw["shipped"] === true,
  };
}

/** Every `skills/<skill>/references/*-rubric.md` the catalog ships, as Quiver rubric bodies. */
export function loadShippedRubrics(pluginDir: string): Row[] {
  const skillsDir = join(pluginDir, "skills");
  if (!existsSync(skillsDir)) return [];
  const out: Row[] = [];
  for (const skill of readdirSync(skillsDir).sort()) {
    if (skill.startsWith("_")) continue;
    const refs = join(skillsDir, skill, "references");
    if (!existsSync(refs)) continue;
    for (const file of readdirSync(refs).filter((f) => f.endsWith("-rubric.md")).sort()) {
      const r = parseRubricMarkdown(readFileSync(join(refs, file), "utf8"));
      if (!r.outputType) continue;
      out.push(
        normalizeRubric({
          output_type: r.outputType,
          audience: r.audience,
          shipped: true,
          high: r.high,
          low: r.low,
          dimensions: r.dimensions.map((d) => ({ name: d.name, scored: d.scored, score_guide: d.guide, maps_to: d.mapsTo || null })),
          sure_yes: r.sureYes,
          sure_no: r.sureNo,
          shape_prompt: r.shapePrompt,
          source_file: `skills/${skill}/references/${file}`,
        }),
      );
    }
  }
  return out;
}

/** Adds the shipped rubrics the workspace has no rubric for yet, minus settings.removeRubrics. */
export function withShippedRubrics(ws: Workspace, shipped: Row[]): Workspace {
  const removed = new Set(ws.settings.removeRubrics ?? []);
  const have = new Set(ws.rubrics.map((r) => `${String(r["output_type"])}|${String(r["audience"] ?? "any")}`));
  const added = shipped.filter((r) => !have.has(`${String(r["output_type"])}|${String(r["audience"] ?? "any")}`));
  return { ...ws, rubrics: [...ws.rubrics, ...added].filter((r) => !removed.has(String(r["output_type"]))) };
}
