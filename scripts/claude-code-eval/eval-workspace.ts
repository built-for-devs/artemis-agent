// Builds the workspace one eval runs against: the base fixture, the plugin's shipped rubrics,
// a synthesised company context when the prompt describes another company, the eval's own
// overlay from the plugin (skills/<skill>/evals/fixtures/<id>.json), and the Treg mapping when
// the eval expects Treg. Dev tool only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalCase } from "../../src/eval/index.ts";
import { mergeOverlay, withShippedRubrics, type Workspace } from "../../src/eval/fake-quiver-workspace.ts";
import { synthWorkspace, type SynthRecord } from "./synth.ts";

type Row = Record<string, unknown>;

/**
 * An overlay's own keys (never merged into the workspace):
 *   _note   what state the overlay sets up
 *   _treg   true or false: connect the fake Treg server (default: decided from the eval text)
 *   _synth  true to still synthesise a company context (default: an overlay skips synthesis)
 */
export interface Overlay {
  data: Row;
  treg?: boolean;
  synth: boolean;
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
  return { data, ...(typeof raw["_treg"] === "boolean" ? { treg: raw["_treg"] } : {}), synth: raw["_synth"] === true };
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

export interface EvalWorkspaceInput {
  base: Workspace;
  shippedRubrics: Row[];
  synth: SynthRecord | null;
  overlay: Overlay | null;
  treg: boolean;
}

export function buildEvalWorkspace(i: EvalWorkspaceInput): Workspace {
  let ws = withShippedRubrics(i.base, i.shippedRubrics);
  if (i.synth?.describes_company && (!i.overlay || i.overlay.synth)) ws = synthWorkspace(ws, i.synth);
  if (i.overlay) ws = withShippedRubrics(mergeOverlay(ws, i.overlay.data), []);
  if (i.treg) ws = { ...ws, integrations: { ...ws.integrations, treg: TREG_INTEGRATION } };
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
