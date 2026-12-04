// OpenAI Chat Completions adapter, also used for OpenRouter through its OpenAI-compatible baseURL.
// https://platform.openai.com/docs/api-reference/chat/create
// https://openrouter.ai/docs/quickstart (baseURL https://openrouter.ai/api/v1)
import OpenAI from "openai";
import { toServiceError } from "../../errors.ts";
import type { CompletionRequest, Message, ProviderAdapter, ProviderResult, Usage } from "../types.ts";

type ChatParams = OpenAI.Chat.ChatCompletionCreateParamsNonStreaming;
type ChatMessage = ChatParams["messages"][number];

export function toOpenAIMessages(system: string, messages: Message[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "assistant") {
      const text = m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
      const calls = m.content.filter((p) => p.type === "tool_call");
      out.push({
        role: "assistant",
        content: text || null,
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((c) => ({
                id: c.id,
                type: "function" as const,
                function: { name: c.name, arguments: JSON.stringify(c.input) },
              })),
            }
          : {}),
      } as ChatMessage);
      continue;
    }
    for (const p of m.content) {
      if (p.type === "tool_result") out.push({ role: "tool", tool_call_id: p.id, content: p.output });
    }
    const text = m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
    if (text) out.push({ role: "user", content: text });
  }
  return out;
}

export class OpenAIAdapter implements ProviderAdapter {
  private readonly client: OpenAI;
  private readonly service: string;
  constructor(apiKey: string, options: { baseURL?: string; service?: string } = {}) {
    this.client = new OpenAI({ apiKey, maxRetries: 2, ...(options.baseURL ? { baseURL: options.baseURL } : {}) });
    this.service = options.service ?? "openai";
  }

  async complete(model: string, req: CompletionRequest): Promise<ProviderResult> {
    const params: ChatParams = {
      model,
      max_completion_tokens: req.maxTokens ?? 8192,
      messages: toOpenAIMessages(req.system, req.messages),
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map((t) => ({
              type: "function" as const,
              function: { name: t.name, description: t.description, parameters: { type: "object", ...t.inputSchema } },
            })),
          }
        : {}),
    };
    let res: OpenAI.Chat.ChatCompletion;
    try {
      res = await this.client.chat.completions.create(params, req.signal ? { signal: req.signal } : undefined);
    } catch (err) {
      throw toServiceError(this.service, err);
    }
    const choice = res.choices[0];
    const msg = choice?.message;
    const toolCalls = (msg?.tool_calls ?? [])
      .filter((c) => c.type === "function")
      .map((c) => {
        const fn = (c as { function: { name: string; arguments: string } }).function;
        let input: Record<string, unknown> = {};
        try {
          input = JSON.parse(fn.arguments || "{}") as Record<string, unknown>;
        } catch {
          input = { _unparsed: fn.arguments };
        }
        return { id: c.id, name: fn.name, input };
      });
    return {
      text: msg?.content ?? "",
      toolCalls,
      usage: openAIUsage(res.usage),
      stopReason: String(choice?.finish_reason ?? "stop"),
    };
  }
}

/** OpenAI caches long prompts on its own. prompt_tokens includes the cached part, so it is subtracted. */
export function openAIUsage(u: OpenAI.CompletionUsage | undefined): Usage {
  const prompt = u?.prompt_tokens ?? 0;
  const cached = u?.prompt_tokens_details?.cached_tokens;
  return {
    inputTokens: typeof cached === "number" ? Math.max(0, prompt - cached) : prompt,
    outputTokens: u?.completion_tokens ?? 0,
    ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
  };
}

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
