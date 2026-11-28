// Drives each real provider SDK against a stubbed fetch, so the adapters are checked
// against the SDKs' actual request and response shapes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "../src/errors.ts";
import { AnthropicAdapter } from "../src/gateway/providers/anthropic.ts";
import { GoogleAdapter } from "../src/gateway/providers/google.ts";
import { OpenAIAdapter } from "../src/gateway/providers/openai.ts";
import type { CompletionRequest } from "../src/gateway/types.ts";

const req: CompletionRequest = {
  tier: "draft",
  system: "sys",
  messages: [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "get_context", input: {} }] },
    { role: "user", content: [{ type: "tool_result", id: "c1", name: "get_context", output: "{}" }] },
  ],
  tools: [{ name: "finish", description: "end", inputSchema: { type: "object", properties: { output: { type: "string" } } } }],
};

function stub(handler: (url: string, body: any) => { status?: number; json: unknown }) {
  const seen: { url: string; body: any }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body ?? (input instanceof Request ? await input.text() : undefined);
    const body = raw ? JSON.parse(String(raw)) : null;
    seen.push({ url, body });
    const r = handler(url, body);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe("provider adapters", () => {
  it("anthropic", async () => {
    const seen = stub(() => ({
      json: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [
          { type: "text", text: "done" },
          { type: "tool_use", id: "tu_1", name: "finish", input: { output: "x" } },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }));
    const res = await new AnthropicAdapter("sk-ant-test").complete("claude-sonnet-5-5", req);
    expect(res).toEqual({ text: "done", toolCalls: [{ id: "tu_1", name: "finish", input: { output: "x" } }], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: "tool_use" });
    expect(seen[0]!.url).toContain("/v1/messages");
    expect(seen[0]!.body).toMatchObject({ model: "claude-sonnet-5-5", system: "sys", tools: [{ name: "finish", input_schema: { type: "object" } }] });
    expect(seen[0]!.body.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "c1" });
  });

  it("anthropic 401 becomes an auth failure", async () => {
    stub(() => ({ status: 401, json: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } }));
    await expect(new AnthropicAdapter("bad").complete("claude-sonnet-5-5", { ...req, tools: [] })).rejects.toBeInstanceOf(AuthError);
  });

  it("openai and openrouter", async () => {
    const seen = stub(() => ({
      json: {
        id: "c",
        object: "chat.completion",
        created: 1,
        model: "gpt-5",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "finish", arguments: '{"output":"y"}' } }, { id: "t2", type: "function", function: { name: "finish", arguments: "not json" } }] },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      },
    }));
    const res = await new OpenAIAdapter("sk-test").complete("gpt-5", req);
    expect(res.toolCalls).toEqual([
      { id: "t1", name: "finish", input: { output: "y" } },
      { id: "t2", name: "finish", input: { _unparsed: "not json" } },
    ]);
    expect(res.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
    expect(seen[0]!.body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    await new OpenAIAdapter("sk-or", { baseURL: "https://openrouter.ai/api/v1", service: "openrouter" }).complete("anthropic/claude-sonnet-5-5", { ...req, tools: [] });
    expect(seen[1]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  it("google", async () => {
    const seen = stub(() => ({
      json: {
        candidates: [{ content: { role: "model", parts: [{ text: "hi" }, { functionCall: { name: "finish", args: { output: "z" } } }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
      },
    }));
    const res = await new GoogleAdapter("AIza-test").complete("gemini-2.5-pro", req);
    expect(res.toolCalls[0]).toMatchObject({ name: "finish", input: { output: "z" } });
    expect(res.usage).toEqual({ inputTokens: 4, outputTokens: 2 });
    expect(seen[0]!.url).toContain("gemini-2.5-pro:generateContent");
    expect(seen[0]!.body.tools[0].functionDeclarations[0].name).toBe("finish");
  });
});
