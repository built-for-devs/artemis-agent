// The finding: the small record every run ends with, written to agent_runs.summary,
// shown on the Runs page and in the notification. Shape exactly as the spec's JSON.
import type { MetricPoint } from "../quiver/client.ts";

export type Range = "usual" | "unusual" | "not established";

export interface NotedLine {
  metric: string;
  value: number;
  delta: number | null;
  range: Range;
}

export interface Produced {
  kind: "artifact" | "decision" | "content" | "research" | "task";
  url?: string;
  id?: string;
}

export interface Finding {
  headline: string;
  line: string;
  noted: NotedLine[];
  produced: Produced[];
  delivered: string[];
  cost_usd: number;
  failed_step: string | null;
}

/** A noted metric as the model reports it; code computes delta and range from Quiver history. */
export interface NotedInput {
  metric: string;
  value: number;
  source?: string;
  slug?: string;
}

const MIN_POINTS = 8;

/**
 * Usual range: the middle of the metric's last eight points (drop the two highest and two
 * lowest, keep the span of the middle four). Fewer than eight points: "not established".
 */
export function usualRange(history: number[]): { low: number; high: number } | null {
  const last = history.slice(-MIN_POINTS);
  if (last.length < MIN_POINTS) return null;
  const sorted = [...last].sort((a, b) => a - b);
  return { low: sorted[2]!, high: sorted[5]! };
}

/**
 * Builds one noted line. `history` holds earlier points only (not the current value):
 * delta is against the latest earlier point; range says whether the new value sits inside
 * the usual range of the last eight points.
 */
export function notedLine(input: NotedInput, history: MetricPoint[]): NotedLine {
  const values = history.map((p) => p.value);
  const previous = values.at(-1);
  const delta = previous === undefined ? null : round(input.value - previous);
  const range = usualRange(values);
  let verdict: Range = "not established";
  if (range) verdict = input.value >= range.low && input.value <= range.high ? "usual" : "unusual";
  return { metric: input.metric, value: input.value, delta, range: verdict };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Headline is a count or a pass ratio, never a prose verdict. */
export function isCountHeadline(headline: string): boolean {
  return /^\d+(\s*(of|\/)\s*\d+)?\b/.test(headline.trim());
}

export function defaultHeadline(noted: NotedLine[], produced: Produced[]): string {
  if (noted.length > 0) {
    const unusual = noted.filter((n) => n.range === "unusual").length;
    return `${unusual} unusual move${unusual === 1 ? "" : "s"}`;
  }
  const decisions = produced.filter((p) => p.kind === "decision").length;
  return `${decisions} decision${decisions === 1 ? "" : "s"}, ${produced.length - decisions} other output${produced.length - decisions === 1 ? "" : "s"}`;
}

export function buildFinding(input: {
  headline?: string;
  line?: string;
  noted?: NotedLine[];
  produced?: Produced[];
  delivered?: string[];
  costUsd: number;
  failedStep?: string | null;
}): Finding {
  const noted = input.noted ?? [];
  const produced = input.produced ?? [];
  const headline = input.headline && isCountHeadline(input.headline) ? input.headline.trim() : defaultHeadline(noted, produced);
  return {
    headline,
    line: (input.line ?? "").trim(),
    noted,
    produced,
    delivered: input.delivered ?? [],
    cost_usd: Math.round(input.costUsd * 10000) / 10000,
    failed_step: input.failedStep ?? null,
  };
}

/** The noted line for bug reports the privacy check held back (in full, or their message). */
export const HELD_BACK_METRIC = "Bug reports held back by the privacy check";

/**
 * The finding with a noted line counting bug reports the privacy check held back, so it shows
 * on the Runs page and in hosted logs, where there are no local run files. Unchanged at zero.
 */
export function withHeldBackNote(finding: Finding, heldBack: number): Finding {
  if (heldBack <= 0) return finding;
  return { ...finding, noted: [...finding.noted, { metric: HELD_BACK_METRIC, value: heldBack, delta: null, range: "not established" }] };
}
