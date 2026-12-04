// The judge's reply must arrive whole. A reply cut off at the token limit is retried once with a
// higher limit; a second cut-off is a plain error, not "unterminated JSON". The stock rubrics in
// tests/fixtures/stock-rubrics are copies of the catalog's (built-for-devs/artemis at f54d0b7),
// the rubrics the stock jobs scored with when every scored job failed at 2,048 tokens.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OutputCutOffError } from "../src/errors.ts";
import { Gateway, wasCutOff } from "../src/gateway/index.ts";
import { reviewOutput } from "../src/review/index.ts";
import { JUDGE_MAX_TOKENS, JUDGE_SYSTEM, judgeReplyBound, judgeTokenLimits, scoreOutput } from "../src/scoring/index.ts";
import { parseRubricMarkdown, type Rubric } from "../src/scoring/rubric.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { startTelemetry } from "../src/telemetry/index.ts";
import { factoryFor, judge, makeConfig, ScriptedAdapter, text } from "./helpers.ts";
import type { ProviderResult } from "../src/gateway/types.ts";

const STOCK = join(import.meta.dirname, "fixtures", "stock-rubrics");
const stockRubrics = readdirSync(STOCK)
  .filter((f) => f.endsWith(".md"))
  .map((f) => ({ file: f, rubric: parseRubricMarkdown(readFileSync(join(STOCK, f), "utf8")) }));

const rubric: Rubric = {
  outputType: "demo-post",
  audience: "any",
  shipped: false,
  high: 8,
  low: 5,
  dimensions: [
    { name: "Specificity", scored: "", guide: "", mapsTo: "" },
    { name: "Voice", scored: "", guide: "", mapsTo: "" },
  ],
  sureYes: [],
  sureNo: ["Uses a word from wordsToAvoid"],
  shapePrompt: "",
  max: 10,
};

/** A judge reply cut off mid-JSON, as the provider reports it. */
function cutOff(stopReason = "max_tokens", outputTokens = 8192): ProviderResult {
  return { text: '{"dimensions":[{"name":"Specificity","score":4,"reason":"Names the queue and the', toolCalls: [], usage: { inputTokens: 3000, outputTokens }, stopReason };
}

function gatewayFor(adapter: ScriptedAdapter, sink?: MemorySink): Gateway {
  const config = makeConfig();
  const telemetry = sink ? startTelemetry({ config, job: "score-test", runId: "run_1", redact: (v) => v, sink, env: {}, now: new Date("2026-11-27T10:00:00.000Z") }) : undefined;
  return new Gateway({ config, adapterFactory: factoryFor(adapter), ...(telemetry ? { telemetry } : {}) });
}

const words = (n: number, word = "evidence"): string => Array.from({ length: n }, () => word).join(" ");

/** The longest reply the judge prompt allows for a rubric: every reason 25 words, every quote 20, shape three sentences. */
function longestReply(r: Rubric): string {
  return JSON.stringify({
    dimensions: r.dimensions.map((d) => ({ name: d.name, score: 3, reason: `${words(25, "specific")}.` })),
    sure_yes: r.sureYes.map((line) => ({ line, pass: false })),
    sure_no: r.sureNo.map((line) => ({ line, hit: false, evidence: `${words(20, "quoted")}` })),
    biggest_reason: `${words(25, "weakest")}.`,
    shape: `${words(25, "shape")}. ${words(25, "shape")}. ${words(25, "shape")}.`,
  });
}

/** A cautious token count: English JSON averages about four characters a token; three over-counts. */
const tokensOf = (s: string): number => Math.ceil(s.length / 3);

describe("gateway stop reasons", () => {
  it("knows each provider's cut-off stop reason", () => {
    for (const reason of ["max_tokens", "model_context_window_exceeded", "length", "MAX_TOKENS"]) expect(wasCutOff(reason)).toBe(true);
    for (const reason of ["end_turn", "tool_use", "stop", "tool_calls", "STOP", "SAFETY"]) expect(wasCutOff(reason)).toBe(false);
  });

  it("returns cutOff with the result and logs the stop reason", async () => {
    const sink = new MemorySink();
    const gw = gatewayFor(new ScriptedAdapter([cutOff(), text("ok")]), sink);
    const first = await gw.complete({ tier: "judge", system: "s", messages: [], maxTokens: 10, purpose: "score" });
    const second = await gw.complete({ tier: "judge", system: "s", messages: [], purpose: "score" });
    expect([first.cutOff, second.cutOff]).toEqual([true, false]);
    expect(gw.traces.map((t) => t.stopReason)).toEqual(["max_tokens", "end_turn"]);
    expect(sink.records().filter((r) => r["event"] === "gateway.call").map((r) => r["stopReason"])).toEqual(["max_tokens", "end_turn"]);
  });
});

describe("scoring: a cut-off judge reply", () => {
  it("asks for one-sentence reasons and starts at 8192 tokens", async () => {
    expect(JUDGE_SYSTEM).toMatch(/each reason is one sentence/);
    const adapter = new ScriptedAdapter([judge([4, 4])]);
    await scoreOutput({ gateway: gatewayFor(adapter), rubric, output: "x" });
    expect(adapter.requests[0]!.req.maxTokens).toBe(JUDGE_MAX_TOKENS);
    expect(adapter.requests[0]!.req.system).toBe(JUDGE_SYSTEM);
  });

  it("retries once with a higher limit and then scores", async () => {
    const adapter = new ScriptedAdapter([cutOff(), judge([5, 4])]);
    const r = await scoreOutput({ gateway: gatewayFor(adapter), rubric, output: "x" });
    expect(r.score).toBe(9);
    expect(adapter.requests.map((q) => q.req.maxTokens)).toEqual([8192, 16384]);
    expect(adapter.requests[1]!.req.messages).toEqual(adapter.requests[0]!.req.messages);
  });

  it("treats OpenAI, OpenRouter and Google cut-offs the same way", async () => {
    for (const reason of ["length", "MAX_TOKENS"]) {
      const adapter = new ScriptedAdapter([cutOff(reason), judge([4, 4])]);
      expect((await scoreOutput({ gateway: gatewayFor(adapter), rubric, output: "x" })).score).toBe(8);
      expect(adapter.requests).toHaveLength(2);
    }
  });

  it("gives a clear error when the retry is cut off too", async () => {
    const adapter = new ScriptedAdapter([cutOff(), cutOff("max_tokens", 16384)]);
    const err = await scoreOutput({ gateway: gatewayFor(adapter), rubric, output: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OutputCutOffError);
    expect((err as Error).message).toBe("The scoring step's output was cut off at 16384 tokens.");
    expect(adapter.requests).toHaveLength(2);
  });

  it("does not retry a reply that ended normally, even when its JSON is bad", async () => {
    const adapter = new ScriptedAdapter([text('{"dimensions":[')]);
    await expect(scoreOutput({ gateway: gatewayFor(adapter), rubric, output: "x" })).rejects.toThrow(/unterminated JSON/);
    expect(adapter.requests).toHaveLength(1);
  });

  it("sizes the limit up for a very large workspace rubric, within the cap", () => {
    const big: Rubric = { ...rubric, dimensions: Array.from({ length: 60 }, (_, i) => ({ name: `D${i}`, scored: "", guide: "", mapsTo: "" })), sureYes: Array(10).fill("y"), sureNo: Array(10).fill("n") };
    const limits = judgeTokenLimits(big);
    expect(limits.first).toBeGreaterThanOrEqual(judgeReplyBound(big));
    expect(limits.first).toBeGreaterThan(JUDGE_MAX_TOKENS);
    expect(limits.retry).toBeLessThanOrEqual(32_000);
  });
});

describe("scoring: every stock rubric fits", () => {
  it("has the stock rubrics to check", () => {
    expect(stockRubrics.map((s) => s.file).sort()).toEqual([
      "context-health-report-rubric.md",
      "marketing-plan-rubric.md",
      "os-health-report-rubric.md",
      "social-week-rubric.md",
      "weekly-report-rubric.md",
    ]);
    for (const { rubric: r } of stockRubrics) expect(r.dimensions.length).toBeGreaterThanOrEqual(5);
  });

  for (const { file, rubric: r } of stockRubrics) {
    it(`scores ${file} end to end with the longest reply the prompt allows`, async () => {
      const reply = longestReply(r);
      const limits = judgeTokenLimits(r);
      expect(tokensOf(reply)).toBeLessThanOrEqual(judgeReplyBound(r));
      expect(judgeReplyBound(r)).toBeLessThanOrEqual(limits.first);
      // Even at the verbosity that overflowed 2,048 tokens on five dimensions (over 400 tokens a reason), 8,192 fits.
      expect(r.dimensions.length * 410 + 600).toBeLessThan(limits.first);
      const adapter = new ScriptedAdapter([text(reply, { inputTokens: 4000, outputTokens: tokensOf(reply) })]);
      const score = await scoreOutput({ gateway: gatewayFor(adapter), rubric: r, output: "A weekly report." });
      expect(score.dimensions.map((d) => d.name)).toEqual(r.dimensions.map((d) => d.name));
      expect(score.score).toBe(6);
      expect(adapter.requests[0]!.req.maxTokens).toBe(limits.first);
    });
  }
});

describe("review: a cut-off reply", () => {
  it("retries once with more room, and keeps a second cut-off reply as it is", async () => {
    const config = makeConfig();
    const retried = new ScriptedAdapter([{ ...text("1. Too long.\n2. No pro"), stopReason: "max_tokens" }, text("1. Too long.\n2. No proof.")]);
    const r = await reviewOutput({ gateway: new Gateway({ config, adapterFactory: factoryFor(retried) }), config, rubric, output: "draft" });
    expect(r.findings).toEqual(["Too long.", "No proof."]);
    expect(retried.requests.map((q) => q.req.maxTokens)).toEqual([4096, 8192]);
    const twice = new ScriptedAdapter([{ ...text("1. Too long."), stopReason: "length" }, { ...text("1. Too long.\n2. No"), stopReason: "length" }]);
    const kept = await reviewOutput({ gateway: new Gateway({ config, adapterFactory: factoryFor(twice) }), config, rubric, output: "draft" });
    expect(kept.findings).toEqual(["Too long.", "No"]);
  });
});
