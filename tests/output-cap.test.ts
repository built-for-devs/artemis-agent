// Output token limits stay where a non-streaming call works: Anthropic refuses a non-streaming
// request whose max_tokens could run past about 21,333 tokens. Scoring, grading and review cap
// at 20,000, and models.maxOutput can lower the cap for a model; the retry is skipped when the
// cap leaves no room above the first limit.
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { OutputCutOffError } from "../src/errors.ts";
import { Gateway } from "../src/gateway/index.ts";
import type { ProviderResult } from "../src/gateway/types.ts";
import { completeWhole, WHOLE_MAX_TOKENS } from "../src/gateway/whole.ts";
import { reviewOutput } from "../src/review/index.ts";
import { JUDGE_MAX_TOKENS_CAP, judgeTokenLimits, scoreOutput } from "../src/scoring/index.ts";
import type { Rubric } from "../src/scoring/rubric.ts";
import { factoryFor, judge, makeConfig, ScriptedAdapter, text } from "./helpers.ts";

const cut = (outputTokens = 8192): ProviderResult => ({ text: '{"dimensions":[{"name":"A","score":4,"reason":"cut', toolCalls: [], usage: { inputTokens: 100, outputTokens }, stopReason: "max_tokens" });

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
  sureNo: [],
  shapePrompt: "",
  max: 10,
};

function gatewayWith(adapter: ScriptedAdapter, maxOutput: Record<string, number> = {}): Gateway {
  const config = makeConfig({ models: { keys: { anthropic: "sk-ant-test-key-0000000000" }, maxOutput } });
  return new Gateway({ config, adapterFactory: factoryFor(adapter) });
}

describe("output token caps", () => {
  it("caps scoring at 20,000, under Anthropic's non-streaming limit, even for a huge rubric", () => {
    expect(WHOLE_MAX_TOKENS).toBe(20_000);
    expect(JUDGE_MAX_TOKENS_CAP).toBeLessThanOrEqual(20_000);
    const big: Rubric = { ...rubric, dimensions: Array.from({ length: 200 }, (_, i) => ({ name: `D${i}`, scored: "", guide: "", mapsTo: "" })), sureYes: Array(40).fill("y"), sureNo: Array(40).fill("n") };
    const limits = judgeTokenLimits(big);
    expect(limits.first).toBeLessThanOrEqual(20_000);
    expect(limits.retry).toBeLessThanOrEqual(20_000);
  });

  it("never sends more than 20,000 even when a caller asks for more", async () => {
    const adapter = new ScriptedAdapter([cut(), text("{}")]);
    await completeWhole(gatewayWith(adapter), { tier: "judge", system: "s", messages: [], maxTokens: 18_000, purpose: "score" }, { step: "scoring step", retryMaxTokens: 36_000 });
    expect(adapter.requests.map((r) => r.req.maxTokens)).toEqual([18_000, 20_000]);
  });

  it("skips the retry when it would ask for the same limit, and says where it was cut off", async () => {
    const adapter = new ScriptedAdapter([cut(20_000)]);
    const err = await completeWhole(gatewayWith(adapter), { tier: "judge", system: "s", messages: [], maxTokens: 20_000, purpose: "score" }, { step: "scoring step", retryMaxTokens: 40_000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OutputCutOffError);
    expect((err as Error).message).toBe("The scoring step's output was cut off at 20000 tokens.");
    expect(adapter.requests).toHaveLength(1);
  });

  it("clamps the first and retry limits to the model's models.maxOutput", async () => {
    const adapter = new ScriptedAdapter([cut(), judge([4, 4])]);
    await scoreOutput({ gateway: gatewayWith(adapter, { "claude-haiku-5-5": 12_000 }), rubric, output: "x" });
    expect(adapter.requests.map((r) => r.req.maxTokens)).toEqual([8192, 12_000]);
  });

  it("with a model cap at or below the first limit, sends the cap once and does not retry", async () => {
    const adapter = new ScriptedAdapter([cut(4096)]);
    const err = await scoreOutput({ gateway: gatewayWith(adapter, { "claude-haiku-5-5": 4096 }), rubric, output: "x" }).catch((e: unknown) => e);
    expect(adapter.requests.map((r) => r.req.maxTokens)).toEqual([4096]);
    expect((err as Error).message).toBe("The scoring step's output was cut off at 4096 tokens.");
  });

  it("review keeps the one cut-off reply when its cap leaves no room to retry", async () => {
    const adapter = new ScriptedAdapter([{ ...text("- Keep the queue name."), stopReason: "max_tokens" }]);
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-test-key-0000000000" }, maxOutput: { "claude-haiku-5-5": 4096 } } });
    const r = await reviewOutput({ gateway: new Gateway({ config, adapterFactory: factoryFor(adapter) }), config, rubric, output: "x" });
    expect(r.findings).toEqual(["- Keep the queue name."]);
    expect(adapter.requests).toHaveLength(1);
    expect(adapter.requests[0]!.req.maxTokens).toBe(4096);
  });

  it("models.maxOutput takes positive whole numbers by model name", () => {
    const base = { quiver: { url: "https://quiver.test/api/mcp", key: "qk_agent_secret_123" }, timezone: "Europe/Dublin" };
    expect(parseConfig({ ...base, models: { keys: { anthropic: "sk-ant-test-key-0000000000" } } }).models.maxOutput).toEqual({});
    expect(parseConfig({ ...base, models: { keys: { anthropic: "sk-ant-test-key-0000000000" }, maxOutput: { "claude-haiku-5-5": 16_000 } } }).models.maxOutput).toEqual({ "claude-haiku-5-5": 16_000 });
    expect(() => parseConfig({ ...base, models: { keys: { anthropic: "sk-ant-test-key-0000000000" }, maxOutput: { "claude-haiku-5-5": 0 } } })).toThrow();
    expect(() => parseConfig({ ...base, models: { keys: { anthropic: "sk-ant-test-key-0000000000" }, maxOutput: { "claude-haiku-5-5": 1.5 } } })).toThrow();
  });
});
