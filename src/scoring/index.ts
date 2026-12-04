// Rubric runner: the judge tier scores an output against the workspace rubric; code turns
// the dimension scores into a 0-10 score (total / max * 10) and routes by high and low.
import { z } from "zod";
import type { Gateway } from "../gateway/index.ts";
import { completeWhole, WHOLE_MAX_TOKENS } from "../gateway/whole.ts";
import { extractJson } from "../util/json.ts";
import { rubricToText, type Rubric } from "./rubric.ts";

export * from "./rubric.ts";

const JudgeSchema = z.object({
  dimensions: z.array(z.object({ name: z.string(), score: z.number().min(0).max(5), reason: z.string().default("") })),
  sure_yes: z.array(z.object({ line: z.string(), pass: z.boolean() })).default([]),
  sure_no: z.array(z.object({ line: z.string(), hit: z.boolean(), evidence: z.string().default("") })).default([]),
  biggest_reason: z.string().default(""),
  shape: z.string().default(""),
});

export interface ScoreResult {
  total: number;
  max: number;
  /** total / max * 10, forced below `low` when a sure-no line hits. */
  score: number;
  autoLow: boolean;
  biggestReason: string;
  dimensions: { name: string; score: number; reason: string }[];
  sureYes: { line: string; pass: boolean }[];
  sureNo: { line: string; hit: boolean; evidence: string }[];
  shape: string;
}

export type Route = "proceed" | "redraft" | "decision";

/** Score routing (spec build rule 4): high proceeds, low redrafts once then decides, between decides; public always decides. */
export function route(score: ScoreResult, thresholds: { high: number; low: number }, opts: { isPublic: boolean; redrafted: boolean }): Route {
  const low = score.autoLow || score.score < thresholds.low;
  if (low && !opts.redrafted) return "redraft";
  if (opts.isPublic || low) return "decision";
  return score.score >= thresholds.high ? "proceed" : "decision";
}

export function computeScore(rubric: Rubric, judged: z.infer<typeof JudgeSchema>): ScoreResult {
  const byName = new Map(judged.dimensions.map((d) => [d.name.toLowerCase(), d]));
  const dimensions = rubric.dimensions.map((d, i) => {
    const j = byName.get(d.name.toLowerCase()) ?? judged.dimensions[i];
    return { name: d.name, score: Math.max(0, Math.min(5, Math.round(j?.score ?? 0))), reason: j?.reason ?? "not scored" };
  });
  const total = dimensions.reduce((s, d) => s + d.score, 0);
  const max = rubric.max || 1;
  const autoLow = judged.sure_no.some((l) => l.hit);
  const raw = Math.round((total / max) * 100) / 10;
  const score = autoLow ? Math.min(raw, Math.max(0, rubric.low - 0.1)) : raw;
  const weakest = [...dimensions].sort((a, b) => a.score - b.score)[0];
  const sureNoHit = judged.sure_no.find((l) => l.hit);
  return {
    total,
    max,
    score: Math.round(score * 10) / 10,
    autoLow,
    biggestReason: sureNoHit ? `sure no: ${sureNoHit.line}` : judged.biggest_reason || (weakest ? `${weakest.name}: ${weakest.reason}` : ""),
    dimensions,
    sureYes: judged.sure_yes,
    sureNo: judged.sure_no,
    shape: judged.shape,
  };
}

/** The judge's first token limit: the gateway default, ample for every stock rubric with one-sentence reasons. */
export const JUDGE_MAX_TOKENS = 8192;
/** The most the judge is ever given, on a retry or for a very large workspace rubric. */
export const JUDGE_MAX_TOKENS_CAP = WHOLE_MAX_TOKENS;
/** Generous token allowances per part of the judge's reply (one-sentence reasons, short quotes). */
const REPLY_BASE_TOKENS = 600;
const REPLY_TOKENS_PER_DIMENSION = 200;
const REPLY_TOKENS_PER_LINE = 150;

/** A generous upper bound on the judge's reply for a rubric, in tokens. */
export function judgeReplyBound(rubric: Rubric): number {
  return REPLY_BASE_TOKENS + rubric.dimensions.length * REPLY_TOKENS_PER_DIMENSION + (rubric.sureYes.length + rubric.sureNo.length) * REPLY_TOKENS_PER_LINE;
}

/** The judge's token limits for a rubric: the first call, and the one retry after a cut-off. */
export function judgeTokenLimits(rubric: Rubric): { first: number; retry: number } {
  const first = Math.min(JUDGE_MAX_TOKENS_CAP, Math.max(JUDGE_MAX_TOKENS, judgeReplyBound(rubric)));
  return { first, retry: Math.min(JUDGE_MAX_TOKENS_CAP, first * 2) };
}

export const JUDGE_SYSTEM = [
  "You score one marketing deliverable against a rubric. Score each dimension 0 to 5 from the deliverable alone.",
  "Check every sure-yes and sure-no line. Quote evidence for any sure-no hit.",
  "Keep it short: each reason is one sentence of at most 25 words, evidence is a quote of at most 20 words (empty when there is no hit), biggest_reason is one sentence, and shape answers the rubric's shape prompt in at most three sentences.",
  'Reply with JSON only: {"dimensions":[{"name":"","score":0,"reason":""}],"sure_yes":[{"line":"","pass":true}],"sure_no":[{"line":"","hit":false,"evidence":""}],"biggest_reason":"","shape":""}',
].join("\n");

export async function scoreOutput(opts: {
  gateway: Gateway;
  rubric: Rubric;
  output: string;
  audience?: unknown;
}): Promise<ScoreResult> {
  const user = [
    rubricToText(opts.rubric),
    opts.audience ? `Audience:\n${JSON.stringify(opts.audience, null, 2)}` : "",
    `Deliverable:\n<<<\n${opts.output}\n>>>`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const limits = judgeTokenLimits(opts.rubric);
  const res = await completeWhole(
    opts.gateway,
    {
      tier: "judge",
      purpose: "score",
      system: JUDGE_SYSTEM,
      messages: [{ role: "user", content: [{ type: "text", text: user }] }],
      maxTokens: limits.first,
    },
    { step: "scoring step", retryMaxTokens: limits.retry },
  );
  const judged = JudgeSchema.parse(extractJson(res.text));
  return computeScore(opts.rubric, judged);
}
