// Independent pass: a fresh gateway call with only the output and the rubric, no run
// context. Uses a second provider when the workspace has keys for two.
import type { ArtemisConfig, Provider } from "../config.ts";
import type { Gateway } from "../gateway/index.ts";
import { completeWhole } from "../gateway/whole.ts";
import { DEFAULT_REVIEW_MODEL } from "../gateway/prices.ts";
import { rubricToText, type Rubric } from "../scoring/rubric.ts";

export interface ReviewResult {
  findings: string[];
  provider: Provider;
  model: string;
  crossProvider: boolean;
}

/** Picks the reviewer: config.models.review, else another provider with a key, else the judge tier. */
export function pickReviewer(config: ArtemisConfig, available: Provider[]): { provider: Provider; model: string; crossProvider: boolean } {
  const main = config.models.provider;
  if (config.models.review && available.includes(config.models.review.provider)) {
    return { ...config.models.review, crossProvider: config.models.review.provider !== main };
  }
  const other = available.find((p) => p !== main && DEFAULT_REVIEW_MODEL[p]);
  if (other) return { provider: other, model: DEFAULT_REVIEW_MODEL[other]!, crossProvider: true };
  return { provider: main, model: config.models.judge, crossProvider: false };
}

/** Room for seven findings, and for a reasoning model's thinking, which counts toward the limit. */
const REVIEW_MAX_TOKENS = 4096;

export async function reviewOutput(opts: { gateway: Gateway; config: ArtemisConfig; rubric: Rubric; output: string }): Promise<ReviewResult> {
  const reviewer = pickReviewer(opts.config, opts.gateway.availableProviders());
  // Findings are read line by line, so a reply still cut off after the retry is kept as it is.
  const res = await completeWhole(opts.gateway, {
    tier: "judge",
    purpose: "review",
    provider: reviewer.provider,
    model: reviewer.model,
    system:
      "You review a draft against its rubric with no other context. List numbered findings, most important first, each one concrete and checkable (quote the line). At most seven. No preamble.",
    messages: [{ role: "user", content: [{ type: "text", text: `${rubricToText(opts.rubric)}\n\nDraft:\n<<<\n${opts.output}\n>>>` }] }],
    maxTokens: REVIEW_MAX_TOKENS,
  }, { step: "review step", retryMaxTokens: REVIEW_MAX_TOKENS * 2, keepCutOff: true });
  const findings = res.text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^\d+[.)]\s+/.test(l))
    .map((l) => l.replace(/^\d+[.)]\s+/, ""));
  return { findings: findings.length > 0 ? findings : [res.text.trim()].filter(Boolean), ...reviewer };
}
