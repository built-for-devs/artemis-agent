import { describe, expect, it } from "vitest";
import { ConfigError, SpendCapError } from "../src/errors.ts";
import { defaultAdapterFactory, Gateway } from "../src/gateway/index.ts";
import { costOf, priceFor } from "../src/gateway/prices.ts";
import { toAnthropicMessages } from "../src/gateway/providers/anthropic.ts";
import { toGeminiContents } from "../src/gateway/providers/google.ts";
import { toOpenAIMessages } from "../src/gateway/providers/openai.ts";
import { createRedactor } from "../src/gateway/redact.ts";
import type { Message } from "../src/gateway/types.ts";
import { textOf } from "../src/gateway/types.ts";
import { startTelemetry } from "../src/telemetry/index.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { factoryFor, makeConfig, ScriptedAdapter, text } from "./helpers.ts";

const msg: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

describe("gateway", () => {
  it("picks the model per tier, prices each call and sums the trace", async () => {
    const adapter = new ScriptedAdapter([text("a", { inputTokens: 1_000_000, outputTokens: 100_000 }), text("b", { inputTokens: 1000, outputTokens: 1000 })]);
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, spend: { perJobUsd: 10, perDayUsd: 20 } } });
    const gw = new Gateway({ config, adapterFactory: factoryFor(adapter) });
    const r1 = await gw.complete({ tier: "draft", system: "s", messages: msg });
    expect(r1.model).toBe("claude-sonnet-5-5");
    expect(r1.costUsd).toBeCloseTo(3 + 1.5);
    await gw.complete({ tier: "judge", system: "s", messages: msg });
    expect(adapter.requests[1]!.model).toBe("claude-haiku-5-5");
    expect(gw.traces).toHaveLength(2);
    expect(gw.costUsd).toBeCloseTo(4.5 + 0.006);
    expect(gw.tokens).toEqual({ input: 1_001_000, output: 101_000 });
  });

  it("fails the job when the per-job cap is crossed, and refuses further calls", async () => {
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, spend: { perJobUsd: 1, perDayUsd: 20 } } });
    const adapter = new ScriptedAdapter([], text("x", { inputTokens: 200_000, outputTokens: 0 }));
    const gw = new Gateway({ config, adapterFactory: factoryFor(adapter) });
    await gw.complete({ tier: "draft", system: "s", messages: msg });
    await expect(gw.complete({ tier: "draft", system: "s", messages: msg })).rejects.toMatchObject({ scope: "job" });
    expect(adapter.requests).toHaveLength(2);
    await expect(gw.complete({ tier: "draft", system: "s", messages: msg })).rejects.toBeInstanceOf(SpendCapError);
    expect(adapter.requests).toHaveLength(2);
  });

  it("counts the day's earlier spend against the per-day cap", async () => {
    const adapter = new ScriptedAdapter([], text("x"));
    const gw = new Gateway({ config: makeConfig(), daySpentUsd: 20, adapterFactory: factoryFor(adapter) });
    await expect(gw.complete({ tier: "judge", system: "s", messages: msg })).rejects.toMatchObject({ scope: "day" });
    expect(adapter.requests).toHaveLength(0);
  });

  it("refuses unpriced models and missing provider keys", async () => {
    const gw = new Gateway({ config: makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, draft: "mystery-model" } }), adapterFactory: factoryFor(new ScriptedAdapter([])) });
    await expect(gw.complete({ tier: "draft", system: "s", messages: msg })).rejects.toBeInstanceOf(ConfigError);
    const gw2 = new Gateway({ config: makeConfig(), adapterFactory: factoryFor(new ScriptedAdapter([])) });
    await expect(gw2.complete({ tier: "judge", provider: "openai", model: "gpt-5", system: "s", messages: msg })).rejects.toBeInstanceOf(ConfigError);
    expect(priceFor("anthropic/claude-sonnet-5-5").inputPerMTok).toBe(3);
    expect(priceFor("custom", { custom: { inputPerMTok: 1, outputPerMTok: 2 } })).toEqual({ inputPerMTok: 1, outputPerMTok: 2 });
    expect(costOf({ inputTokens: 2_000_000, outputTokens: 0 }, { inputPerMTok: 1, outputPerMTok: 9 })).toBe(2);
  });

  it("logs sizes and hashes, not prompts or output, unless logs.content is on", async () => {
    const config = makeConfig();
    const sink = new MemorySink();
    const tel = startTelemetry({ config, job: "j", runId: "r1", redact: createRedactor([]), sink, env: {} });
    const gw = new Gateway({ config, telemetry: tel, adapterFactory: factoryFor(new ScriptedAdapter([text("the private draft")])) });
    await gw.complete({ tier: "draft", system: "secret system prompt", messages: msg });
    await tel.end("done");
    const all = sink.lines.join("\n");
    expect(all).not.toContain("secret system prompt");
    expect(all).not.toContain("the private draft");
    const call = sink.records().find((r) => r["event"] === "gateway.call")!;
    expect(call).toMatchObject({ system_chars: 20, output_chars: 17, messages_count: 1 });
    expect(String(call["output_sha256"])).toMatch(/^[0-9a-f]{64}$/);
    expect(call["system"]).toBeUndefined();
  });

  it("writes a redacted per-call trace into the run log", async () => {
    const config = makeConfig({ logs: { content: true } as never });
    const sink = new MemorySink();
    const tel = startTelemetry({ config, job: "j", runId: "r1", redact: createRedactor(["qk_agent_secret_123"]), sink, env: {} });
    const adapter = new ScriptedAdapter([text("the key is qk_agent_secret_123 and sk-ant-api03-abcdefghijklmnop")]);
    const gw = new Gateway({ config, telemetry: tel, adapterFactory: factoryFor(adapter) });
    await gw.complete({ tier: "draft", system: "Authorization: Bearer abcdefghijklmnop", messages: msg, purpose: "agent-loop" });
    await tel.end("done");
    const call = sink.records().find((r) => r["event"] === "gateway.call")!;
    expect(call["model"]).toBe("claude-sonnet-5-5");
    expect(call["output"]).toBe("the key is [redacted] and [redacted]");
    expect(call["system"]).toBe("Authorization: [redacted]");
    expect(sink.lines.join("\n")).not.toContain("qk_agent_secret_123");
    const span = sink.records().find((r) => r["event"] === "span" && r["name"] === "gateway.complete")!;
    expect((span["attributes"] as Record<string, unknown>)["gen_ai.usage.input_tokens"]).toBe(1000);
  });

  it("lists providers with keys and builds real adapters", () => {
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456", openai: "sk-openai-123456789012345678", google: "AIza-test", openrouter: "sk-or-v1-x" } } });
    const gw = new Gateway({ config });
    expect(gw.availableProviders().sort()).toEqual(["anthropic", "google", "openai", "openrouter"]);
    for (const p of ["anthropic", "openai", "openrouter", "google"] as const) expect(defaultAdapterFactory(p, "k")).toBeDefined();
  });
});

describe("redaction", () => {
  it("removes configured secrets, known token shapes and sensitive keys", () => {
    const r = createRedactor(["supersecretvalue"]);
    const out = r({
      a: "x supersecretvalue y",
      b: ["ghp_abcdefghijklmnopqrstuvwxyz", "github_pat_abcdefghijklmnopqrstuvwxyz"],
      c: { Authorization: "anything", token: "t", nested: { "X-Treg-Token": "tt" } },
      d: "re_abcdefghijklmnopqrstu and xoxb-1234567890-abc and AIzaSyA1234567890abcdefghij",
      e: 42,
    }) as Record<string, unknown>;
    expect(out).toEqual({
      a: "x [redacted] y",
      b: ["[redacted]", "[redacted]"],
      c: { Authorization: "[redacted]", token: "[redacted]", nested: { "X-Treg-Token": "[redacted]" } },
      d: "[redacted] and [redacted] and [redacted]",
      e: 42,
    });
  });
});

describe("provider message mapping", () => {
  const convo: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "text", text: "calling" }, { type: "tool_call", id: "c1", name: "get_context", input: {} }] },
    { role: "user", content: [{ type: "tool_result", id: "c1", name: "get_context", output: "{}", isError: false }] },
  ];
  it("anthropic uses tool_use and tool_result blocks", () => {
    const m = toAnthropicMessages(convo) as unknown as { content: { type: string }[] }[];
    expect(m[1]!.content.map((c) => c.type)).toEqual(["text", "tool_use"]);
    expect(m[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "c1" });
  });
  it("openai uses tool_calls and tool messages", () => {
    const m = toOpenAIMessages("sys", convo) as unknown as Record<string, unknown>[];
    expect(m.map((x) => x["role"])).toEqual(["system", "user", "assistant", "tool"]);
    expect((m[2]!["tool_calls"] as { function: { name: string } }[])[0]!.function.name).toBe("get_context");
  });
  it("gemini uses functionCall and functionResponse parts", () => {
    const m = toGeminiContents(convo);
    expect(m[1]!.role).toBe("model");
    expect(m[1]!.parts![1]!.functionCall!.name).toBe("get_context");
    expect(m[2]!.parts![0]!.functionResponse!.response).toEqual({ output: "{}" });
  });
  it("textOf joins text parts", () => {
    expect(textOf(convo[1]!.content)).toBe("calling");
  });
});
