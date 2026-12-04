// Prompt caching: where the Anthropic breakpoints go, how each provider's cached tokens are
// mapped, how they are priced, and that spend caps count them. No network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpendCapError } from "../src/errors.ts";
import { Gateway } from "../src/gateway/index.ts";
import { costOf, priceFor } from "../src/gateway/prices.ts";
import { AnthropicAdapter, toAnthropicParams } from "../src/gateway/providers/anthropic.ts";
import { GoogleAdapter } from "../src/gateway/providers/google.ts";
import { OpenAIAdapter } from "../src/gateway/providers/openai.ts";
import type { CompletionRequest, ProviderAdapter, ProviderResult, Usage } from "../src/gateway/types.ts";
import { agentLoop } from "../src/runner/loop.ts";
import { buildPrompt } from "../src/runner/prompt.ts";
import { ToolRegistry } from "../src/runner/tools.ts";
import { loadSkill } from "../src/skills/loader.ts";
import { startTelemetry } from "../src/telemetry/index.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { createRedactor } from "../src/gateway/redact.ts";
import { factoryFor, finish, LOCAL, makeConfig, ScriptedAdapter, text, toolCall } from "./helpers.ts";

afterEach(() => vi.unstubAllGlobals());

/** Counts every cache_control marker anywhere in a request body. */
function breakpoints(body: unknown): string[] {
  const found: string[] = [];
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "cache_control") found.push(path);
        else walk(x, `${path}.${k}`);
      }
    }
  };
  walk(body, "");
  return found;
}

/** Runs the real agent loop for `turns` turns (the last calls finish) and returns each request it sent. */
async function loopRequests(turns: number): Promise<CompletionRequest[]> {
  const reg = new ToolRegistry();
  reg.add({ name: "get_context", description: "read context", inputSchema: { type: "object", properties: {} } }, async () => ({ fields: "x".repeat(400) }));
  const script: ProviderResult[] = [
    ...Array.from({ length: turns - 1 }, (_, i) => toolCall("get_context", {}, `c${i}`)),
    finish({ output: "done" }),
  ];
  const scripted = new ScriptedAdapter(script);
  // The loop appends to one messages array, so snapshot each request as it is sent.
  const sent: CompletionRequest[] = [];
  const adapter: ProviderAdapter = {
    complete: (model, r) => {
      sent.push(structuredClone(r));
      return scripted.complete(model, r);
    },
  };
  const gateway = new Gateway({ config: makeConfig(), adapterFactory: factoryFor(adapter) });
  await agentLoop({ gateway, registry: reg, system: "RULES + SKILL", user: "Run the skill now." });
  return sent;
}

describe("anthropic cache breakpoints for the agent loop", () => {
  it("marks the tools+system prefix and the newest two turns, at most 4, and only when asked", async () => {
    const reqs = await loopRequests(6);
    expect(reqs).toHaveLength(6);
    for (const req of reqs) expect(req.cache).toBe(true);

    const last = toAnthropicParams("claude-sonnet-5-5", reqs[5]!);
    const marks = breakpoints(last);
    expect(marks.length).toBeLessThanOrEqual(4);
    const n = last.messages.length; // 11: user, then 5 x (assistant, tool results)
    expect(marks).toEqual([".system[0]", `.messages[${n - 3}].content[0]`, `.messages[${n - 1}].content[0]`]);
    expect(last.messages[n - 1]!.role).toBe("user");
    expect(last.messages[n - 3]!.role).toBe("user");
    // Tools come before system in the cached prefix, so the system breakpoint covers them; no extra marker.
    expect(breakpoints(last.tools)).toEqual([]);

    const first = toAnthropicParams("claude-sonnet-5-5", reqs[0]!);
    expect(breakpoints(first)).toEqual([".system[0]", ".messages[0].content[0]"]);

    // Each turn's newest breakpoint becomes the next turn's previous one, so the next turn reads it.
    for (let i = 1; i < reqs.length; i += 1) {
      const prev = toAnthropicParams("claude-sonnet-5-5", reqs[i - 1]!);
      const cur = toAnthropicParams("claude-sonnet-5-5", reqs[i]!);
      expect(cur.messages.length - 3).toBe(prev.messages.length - 1);
      expect(JSON.stringify(cur.messages[prev.messages.length - 1]!.content)).toBe(JSON.stringify(prev.messages[prev.messages.length - 1]!.content));
    }

    const plain = toAnthropicParams("claude-haiku-5-5", { ...reqs[5]!, cache: false });
    expect(breakpoints(plain)).toEqual([]);
    expect(plain.system).toBe("RULES + SKILL");
    // The caller's messages are not mutated by adding breakpoints.
    expect(breakpoints(reqs)).toEqual([]);
  });

  it("puts the prefix breakpoint on the last tool when there is no system prompt", () => {
    const params = toAnthropicParams("claude-sonnet-5-5", {
      tier: "draft",
      system: "",
      cache: true,
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      tools: [
        { name: "a", description: "a", inputSchema: {} },
        { name: "b", description: "b", inputSchema: {} },
      ],
    });
    expect(breakpoints(params)).toEqual([".messages[0].content[0]", ".tools[1]"]);
  });

  it("keeps the cached prefix identical across turns and runs: nothing per-turn or per-run in it", async () => {
    const reqs = await loopRequests(4);
    const prefix = (r: CompletionRequest) => JSON.stringify({ system: r.system, tools: r.tools });
    for (const r of reqs) expect(prefix(r)).toBe(prefix(reqs[0]!));
    // History only grows: every earlier message is resent unchanged.
    for (let i = 1; i < reqs.length; i += 1) {
      expect(JSON.stringify(reqs[i]!.messages.slice(0, reqs[i - 1]!.messages.length))).toBe(JSON.stringify(reqs[i - 1]!.messages));
    }

    // Run facts (dates, inputs, audience, redraft feedback) go in the user turn, not the system prompt.
    const skill = await loadSkill(LOCAL, "demo-post");
    const base = { skill, rubric: null, context: { fields: { a: 1 }, audience: null, pulls: {}, missing: [], rubric: null } };
    const monday = buildPrompt({ ...base, facts: { weekStart: "2026-11-16", runId: "r1" }, inputs: { topic: "a" } });
    const tuesday = buildPrompt({ ...base, facts: { weekStart: "2026-11-23", runId: "r2" }, inputs: { topic: "b" }, existingArtifactId: "a1", feedback: "shorter" });
    expect(tuesday.system).toBe(monday.system);
    expect(monday.system).not.toMatch(/2026-11|r1\b/);
    expect(tuesday.user).toContain("2026-11-23");
  });
});

function stub(json: unknown) {
  const seen: any[] = [];
  vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    seen.push(init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
  });
  return seen;
}

const req: CompletionRequest = { tier: "draft", system: "sys", cache: true, messages: [{ role: "user", content: [{ type: "text", text: "go" }] }] };

describe("cached-token usage per provider", () => {
  it("anthropic: input_tokens is already uncached; reads and writes map across, and the request carries breakpoints", async () => {
    const seen = stub({
      id: "m",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 9000, cache_creation_input_tokens: 1200 },
    });
    const res = await new AnthropicAdapter("sk-ant-test").complete("claude-sonnet-5-5", req);
    expect(res.usage).toEqual({ inputTokens: 50, outputTokens: 20, cacheReadTokens: 9000, cacheWriteTokens: 1200 });
    expect(seen[0].system).toEqual([{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
    expect(seen[0].messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
  });

  it("openai: cached_tokens is subtracted from prompt_tokens", async () => {
    stub({
      id: "c",
      object: "chat.completion",
      created: 1,
      model: "gpt-5",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 10_000, completion_tokens: 30, total_tokens: 10_030, prompt_tokens_details: { cached_tokens: 8_192 } },
    });
    const res = await new OpenAIAdapter("sk-test").complete("gpt-5", req);
    expect(res.usage).toEqual({ inputTokens: 1_808, outputTokens: 30, cacheReadTokens: 8_192 });
  });

  it("google: cachedContentTokenCount is subtracted from promptTokenCount", async () => {
    stub({
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5_000, cachedContentTokenCount: 4_000, candidatesTokenCount: 12 },
    });
    const res = await new GoogleAdapter("AIza-test").complete("gemini-2.5-pro", req);
    expect(res.usage).toEqual({ inputTokens: 1_000, outputTokens: 12, cacheReadTokens: 4_000 });
  });
});

describe("gemini usage counts thinking and tool-use prompt tokens", () => {
  it("bills thoughtsTokenCount as output and toolUsePromptTokenCount as input", async () => {
    stub({
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5_000, cachedContentTokenCount: 4_000, candidatesTokenCount: 12, thoughtsTokenCount: 800, toolUsePromptTokenCount: 300 },
    });
    const res = await new GoogleAdapter("AIza-test").complete("gemini-2.5-pro", req);
    expect(res.usage).toEqual({ inputTokens: 1_300, outputTokens: 812, cacheReadTokens: 4_000 });
  });
});

describe("cache pricing", () => {
  it("prices Anthropic reads at 0.1x input and 5-minute writes at 1.25x", () => {
    const sonnet = priceFor("claude-sonnet-5-5");
    expect(sonnet.cacheReadPerMTok).toBeCloseTo(sonnet.inputPerMTok * 0.1);
    expect(sonnet.cacheWritePerMTok).toBeCloseTo(sonnet.inputPerMTok * 1.25);
    const usage: Usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 };
    expect(costOf(usage, sonnet)).toBeCloseTo(3 + 15 + 0.3 + 3.75);
    // OpenAI reports no cache writes; its price carries a read rate only.
    expect(priceFor("gpt-5").cacheWritePerMTok).toBeUndefined();
    expect(costOf({ ...usage, cacheWriteTokens: 0 }, priceFor("gpt-5"))).toBeCloseTo(1.25 + 10 + 0.125);
  });

  it("prices a model with no cache rates conservatively: reads at input, writes at 1.25x input", () => {
    expect(costOf({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }, { inputPerMTok: 2, outputPerMTok: 8 })).toBeCloseTo(2 + 2.5);
  });

  it("accepts cache rates in config.models.prices", () => {
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, prices: { custom: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.05 } } } });
    expect(priceFor("custom", config.models.prices).cacheReadPerMTok).toBe(0.05);
  });
});

/**
 * Simulates the Anthropic cache from the request the adapter would actually send
 * (toAnthropicParams). The prompt is flattened in cache order (tools, system, message
 * blocks). Each cache_control marker names a prefix: the longest prefix already stored is
 * read, the rest up to the last marker is written, and anything after it is uncached input.
 * With no markers nothing is cached. Tokens are chars / 4.
 */
class CacheSimAdapter implements ProviderAdapter {
  private readonly stored = new Set<string>();
  private readonly inner: ScriptedAdapter;
  constructor(inner: ScriptedAdapter) {
    this.inner = inner;
  }
  async complete(model: string, r: CompletionRequest): Promise<ProviderResult> {
    const res = await this.inner.complete(model, r);
    const params = toAnthropicParams(model, r);
    const strip = (b: object): unknown => Object.fromEntries(Object.entries(b).filter(([k]) => k !== "cache_control"));
    const blocks: { key: string; marked: boolean }[] = [];
    for (const t of params.tools ?? []) blocks.push({ key: JSON.stringify(strip(t)), marked: "cache_control" in t });
    const system = typeof params.system === "string" ? [{ type: "text", text: params.system }] : (params.system ?? []);
    for (const b of system) blocks.push({ key: JSON.stringify(strip(b)), marked: "cache_control" in b });
    for (const m of params.messages) {
      const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      for (const b of content) blocks.push({ key: m.role + JSON.stringify(strip(b)), marked: "cache_control" in b });
    }
    const tokens = (n: number) => Math.ceil(blocks.slice(0, n).reduce((a, b) => a + b.key.length, 0) / 4);
    const marks = blocks.flatMap((b, i) => (b.marked ? [i + 1] : []));
    const prefixKey = (n: number) => blocks.slice(0, n).map((b) => b.key).join("\n");
    const total = tokens(blocks.length);
    if (marks.length === 0) return { ...res, usage: { inputTokens: total, outputTokens: 500 } };
    const hit = [...marks].reverse().find((n) => this.stored.has(prefixKey(n))) ?? 0;
    const lastMark = marks[marks.length - 1]!;
    for (const n of marks) this.stored.add(prefixKey(n));
    const usage: Usage = {
      inputTokens: total - tokens(lastMark),
      outputTokens: 500,
      cacheReadTokens: tokens(hit),
      cacheWriteTokens: tokens(lastMark) - tokens(hit),
    };
    return { ...res, usage };
  }
}

describe("cost of a cached agent loop", () => {
  async function runLoop(cache: boolean): Promise<Gateway> {
    const reg = new ToolRegistry();
    // A big stable prefix (skill + tools) and sizeable tool results, like a real job.
    reg.add({ name: "read", description: "d".repeat(20_000), inputSchema: { type: "object", properties: {} } }, async () => "r".repeat(16_000));
    const scripted = new ScriptedAdapter([...Array.from({ length: 5 }, (_, i) => toolCall("read", {}, `c${i}`)), finish({ output: "done" })]);
    const sim = new CacheSimAdapter(scripted);
    const adapter: ProviderAdapter = { complete: (m, r) => sim.complete(m, cache ? r : { ...r, cache: false }) };
    const gateway = new Gateway({ config: makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, spend: { perJobUsd: 50, perDayUsd: 50 } } }), adapterFactory: factoryFor(adapter) });
    await agentLoop({ gateway, registry: reg, system: "s".repeat(60_000), user: "Run the skill now." });
    expect(gateway.traces).toHaveLength(6);
    return gateway;
  }

  it("a 6-turn loop reads each earlier turn from cache through the real breakpoints, and costs much less", async () => {
    const off = await runLoop(false);
    const on = await runLoop(true);
    const price = priceFor("claude-sonnet-5-5");
    const sum = (gw: Gateway, k: "inputTokens" | "cacheReadTokens" | "cacheWriteTokens") => gw.traces.reduce((a, t) => a + (t[k] ?? 0), 0);

    // Same total input either way; only how it is billed changes.
    expect(sum(on, "inputTokens") + sum(on, "cacheReadTokens") + sum(on, "cacheWriteTokens")).toBe(sum(off, "inputTokens"));
    const expectedOn = (sum(on, "cacheReadTokens") * 0.3 + sum(on, "cacheWriteTokens") * 3.75 + 6 * 500 * 15) / 1e6;
    const expectedOff = (sum(off, "inputTokens") * 3 + 6 * 500 * 15) / 1e6;
    expect(on.costUsd).toBeCloseTo(expectedOn, 9);
    expect(off.costUsd).toBeCloseTo(expectedOff, 9);
    expect(price.inputPerMTok).toBe(3);
    // The hits come from the breakpoints: turn 1 only writes, every later turn reads the whole previous prompt.
    expect(on.traces[0]!.cacheReadTokens).toBe(0);
    for (const t of on.traces.slice(1)) expect(t.cacheReadTokens).toBeGreaterThan(t.cacheWriteTokens!);
    for (let i = 1; i < 6; i += 1) {
      const prev = on.traces[i - 1]!;
      expect(on.traces[i]!.cacheReadTokens).toBe(prev.cacheReadTokens! + prev.cacheWriteTokens!);
    }
    expect(off.traces.every((t) => t.cacheReadTokens === undefined)).toBe(true);
    // Turn 1 pays 1.25x to write; turns 2-6 read the earlier prefix at 0.1x. Well over half the input cost goes.
    expect(on.costUsd).toBeLessThan(off.costUsd * 0.5);
  });
});

describe("spend caps count cached tokens", () => {
  it("a call whose cache writes cross the job cap fails the job", async () => {
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, spend: { perJobUsd: 1, perDayUsd: 20 } } });
    // 300k written on sonnet = $1.125, with almost no uncached input.
    const adapter = new ScriptedAdapter([{ ...text("x"), usage: { inputTokens: 10, outputTokens: 0, cacheWriteTokens: 300_000 } }]);
    const gw = new Gateway({ config, adapterFactory: factoryFor(adapter) });
    await expect(gw.complete({ tier: "draft", system: "s", messages: [], cache: true })).rejects.toBeInstanceOf(SpendCapError);
    expect(gw.costUsd).toBeCloseTo(1.125 + 0.00003);
  });

  it("cache reads count toward the day cap", async () => {
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, spend: { perJobUsd: 2, perDayUsd: 2 } } });
    // 4M read on sonnet = $1.20, on top of $1 already spent today.
    const adapter = new ScriptedAdapter([{ ...text("x"), usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 4_000_000 } }]);
    const gw = new Gateway({ config, daySpentUsd: 1, adapterFactory: factoryFor(adapter) });
    await expect(gw.complete({ tier: "draft", system: "s", messages: [] })).rejects.toMatchObject({ scope: "day" });
    expect(gw.remainingUsd()).toBe(0);
  });
});

describe("gateway.call trace row", () => {
  it("records cacheReadTokens and cacheWriteTokens when the provider reports them, and omits them otherwise", async () => {
    const config = makeConfig();
    const sink = new MemorySink();
    const tel = startTelemetry({ config, job: "j", runId: "r1", redact: createRedactor([]), sink, env: {} });
    const adapter = new ScriptedAdapter([{ ...text("a"), usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: 900, cacheWriteTokens: 100 } }, text("b")]);
    const gw = new Gateway({ config, telemetry: tel, adapterFactory: factoryFor(adapter) });
    await gw.complete({ tier: "draft", system: "s", messages: [], cache: true });
    await gw.complete({ tier: "judge", system: "s", messages: [] });
    await tel.end("done");
    const calls = sink.records().filter((r) => r["event"] === "gateway.call");
    expect(calls[0]).toMatchObject({ inputTokens: 5, outputTokens: 7, cacheReadTokens: 900, cacheWriteTokens: 100 });
    expect(calls[0]!["costUsd"]).toBeCloseTo((5 * 3 + 7 * 15 + 900 * 0.3 + 100 * 3.75) / 1e6, 12);
    expect(calls[1]).not.toHaveProperty("cacheReadTokens");
    expect(gw.traces[0]).toMatchObject({ cacheReadTokens: 900, cacheWriteTokens: 100 });
    const spans = sink.records().filter((r) => r["event"] === "span" && r["name"] === "gateway.complete");
    expect(spans[0]!["attributes"]).toMatchObject({ "gen_ai.usage.input_tokens": 5, "gen_ai.usage.cache_read_tokens": 900, "gen_ai.usage.cache_write_tokens": 100 });
    expect(spans[1]!["attributes"]).not.toHaveProperty("gen_ai.usage.cache_read_tokens");
  });
});
