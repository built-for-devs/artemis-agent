// Builds the workspace one eval runs against: the base fixture, the plugin's shipped rubrics,
// a synthesised company context when the prompt describes another company, the eval's own
// overlay from the plugin (skills/<skill>/evals/fixtures/<id>.json), and the Treg mapping when
// the eval expects Treg. Dev tool only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalCase } from "../../src/eval/index.ts";
import type { SourceKind } from "./fake-sources.ts";
import { mergeOverlay, withShippedRubrics, type Workspace } from "../../src/eval/fake-quiver-workspace.ts";
import { synthWorkspace, type SynthRecord } from "./synth.ts";

type Row = Record<string, unknown>;

/**
 * An overlay's own keys (never merged into the workspace):
 *   _note   what state the overlay sets up
 *   _treg   true or false: connect the fake Treg server (default: decided from the eval text)
 *   _synth  true to still synthesise a company context (default: an overlay skips synthesis)
 *   _analytics, _search_console  true or false: connect that fake source server (default: decided
 *           from the skill's artemis-adapters and the eval text)
 */
export interface Overlay {
  data: Row;
  treg?: boolean;
  synth: boolean;
  sources?: Partial<Record<SourceKind, boolean>>;
}

export function overlayPath(pluginDir: string, skill: string, id: number): string {
  return join(pluginDir, "skills", skill, "evals", "fixtures", `${id}.json`);
}

export function loadOverlay(pluginDir: string, skill: string, id: number): Overlay | null {
  const file = overlayPath(pluginDir, skill, id);
  if (!existsSync(file)) return null;
  let raw: Row;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Row;
  } catch (err) {
    throw new Error(`overlay ${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const data = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith("_")));
  const sources: Partial<Record<SourceKind, boolean>> = {
    ...(typeof raw["_analytics"] === "boolean" ? { analytics: raw["_analytics"] } : {}),
    ...(typeof raw["_search_console"] === "boolean" ? { "search-console": raw["_search_console"] } : {}),
  };
  return { data, ...(typeof raw["_treg"] === "boolean" ? { treg: raw["_treg"] } : {}), synth: raw["_synth"] === true, ...(Object.keys(sources).length ? { sources } : {}) };
}

/** The adapter categories a skill declares in its `artemis-adapters` metadata, without "(optional)". */
export function skillAdapters(skillMd: string): string[] {
  const m = /^\s*artemis-adapters:\s*"([^"]*)"/m.exec(skillMd);
  if (!m) return [];
  return m[1]!.split(",").map((s) => s.replace(/\(optional\)/i, "").trim().toLowerCase()).filter((s) => s && s !== "none");
}

const SOURCE_NAMES: Record<SourceKind, string> = {
  analytics: "analytics|posthog|ga4|google analytics|plausible",
  "search-console": "search console|google search console|gsc",
};

/** The integrations key each source is recorded under in the fixture. */
export const SOURCE_INTEGRATION_KEYS: Record<SourceKind, string[]> = { analytics: ["analytics"], "search-console": ["search_console", "search-console"] };

/** True when the prompt says the source is missing ("no analytics", "PostHog isn't connected"). */
export function promptRulesOut(kind: SourceKind, prompt: string): boolean {
  const n = SOURCE_NAMES[kind];
  const before = new RegExp(`\\b(no|without|not|isn'?t|aren'?t|don'?t have|missing)\\b[^.]{0,20}\\b(${n})\\b`, "i");
  const after = new RegExp(`\\b(${n})\\b[^.]{0,20}\\b(isn'?t|is not|not|aren'?t|are not)\\b[^.]{0,6}\\b(connected|set up|available|hooked up)|\\b(${n})\\b[^.]{0,12}\\b(is|are) (missing|disconnected|down)`, "i");
  return before.test(prompt) || after.test(prompt);
}

/**
 * A fake source server is connected when the overlay says so; else when the skill declares that
 * adapter category, the prompt does not say it is missing, and the overlay does not remove its
 * integration.
 */
export function wantsSource(kind: SourceKind, adapters: string[], c: EvalCase, overlay: Overlay | null): boolean {
  const forced = overlay?.sources?.[kind];
  if (forced !== undefined) return forced;
  if (!adapters.includes(kind)) return false;
  const integrations = overlay?.data["integrations"] as Row | undefined;
  if (integrations && SOURCE_INTEGRATION_KEYS[kind].some((k) => k in integrations && integrations[k] === null)) return false;
  return !promptRulesOut(kind, c.prompt);
}

const NEGATED_TREG = /\b(no|without|not|isn'?t|aren'?t|don'?t have)\b[^.]{0,20}\btreg\b|\btreg\b[^.]{0,20}\b(isn'?t|is not|not) (connected|set up)/i;

/** Treg is connected when the overlay says so, else when the prompt, expected output or assertions name it (and the prompt does not rule it out). */
export function wantsTreg(c: EvalCase, overlay: Overlay | null): boolean {
  if (overlay?.treg !== undefined) return overlay.treg;
  if (NEGATED_TREG.test(c.prompt)) return false;
  return /\btreg\b/i.test([c.prompt, c.expected_output, ...c.assertions].join("\n"));
}

/** Drops a trailing "(Fixture: ...)" note from a prompt: the overlay sets that state up, and no person writes it. */
export function stripFixtureNote(prompt: string): string {
  return prompt.replace(/\s*\(Fixture:[^)]*\)\s*$/i, "").trim();
}

export const TREG_INTEGRATION = { tool: "treg", fields: { token_env: "TREG_TOKEN", connector: "mcp", max_cost_usd: "0.05" } };

/** The integration a connected fake source gets when the workspace has none mapped. */
export const SOURCE_INTEGRATIONS: Record<SourceKind, [string, Row]> = {
  analytics: ["analytics", { tool: "posthog", fields: { connector: "mcp", signups: "user_signed_up", sessions: "$pageview sessions" } }],
  "search-console": ["search_console", { tool: "google", fields: { connector: "mcp", property: "sc-domain:example.dev" } }],
};

export interface EvalWorkspaceInput {
  base: Workspace;
  shippedRubrics: Row[];
  synth: SynthRecord | null;
  overlay: Overlay | null;
  treg: boolean;
  /** Fake source servers connected for this eval; a source ruled out by the prompt loses its integration. */
  sources?: Partial<Record<SourceKind, boolean>>;
}

function withSources(ws: Workspace, sources: Partial<Record<SourceKind, boolean>>): Workspace {
  let integrations: Row = { ...ws.integrations };
  for (const [kind, on] of Object.entries(sources) as [SourceKind, boolean][]) {
    const keys = SOURCE_INTEGRATION_KEYS[kind];
    if (!on) integrations = Object.fromEntries(Object.entries(integrations).filter(([k]) => !keys.includes(k)));
    else if (!keys.some((k) => integrations[k])) integrations = { ...integrations, [SOURCE_INTEGRATIONS[kind][0]]: SOURCE_INTEGRATIONS[kind][1] };
  }
  return { ...ws, integrations };
}

export function buildEvalWorkspace(i: EvalWorkspaceInput): Workspace {
  let ws = withShippedRubrics(i.base, i.shippedRubrics);
  if (i.synth?.describes_company && (!i.overlay || i.overlay.synth)) ws = synthWorkspace(ws, i.synth);
  if (i.overlay) ws = withShippedRubrics(mergeOverlay(ws, i.overlay.data), []);
  if (i.treg) ws = { ...ws, integrations: { ...ws.integrations, treg: TREG_INTEGRATION } };
  if (i.sources) ws = withSources(ws, i.sources);
  return ws;
}

/** Brand then competitor names for the fake Treg's canned answers. */
export function brandNames(ws: Workspace): string[] {
  const sets = (ws.context["aiVisibility"] as Row | null | undefined)?.["sets"];
  const set = Array.isArray(sets) ? (sets[0] as Row | undefined) : undefined;
  const terms = (v: unknown) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const brand = terms(set?.["brand_terms"])[0] ?? String(ws.context["positioningStatement"] ?? "").split(/\s+is\s+/)[0] ?? "";
  const competitors = [...terms(set?.["competitor_terms"]), ...ws.competitors.map((c) => String(c["name"]))];
  return [...new Set([brand, ...competitors].filter((n) => n && n.length < 40))];
}
