// Anthropic Messages API adapter. https://docs.anthropic.com/en/api/messages
// Prompt caching: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
import Anthropic from "@anthropic-ai/sdk";
import { toServiceError } from "../../errors.ts";
import type { CompletionRequest, Message, ProviderAdapter, ProviderResult, ToolCall, Usage } from "../types.ts";

type AnthropicParams = Parameters<Anthropic["messages"]["create"]>[0];
type AnthropicMessage = AnthropicParams["messages"][number];

/** Default 5-minute TTL: agent-loop turns are seconds apart. */
const EPHEMERAL: Anthropic.CacheControlEphemeral = Object.freeze({ type: "ephemeral" as const });

export function toAnthropicMessages(messages: Message[]): AnthropicParams["messages"] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content.map((p) => {
      switch (p.type) {
        case "text":
          return { type: "text" as const, text: p.text };
        case "tool_call":
          return { type: "tool_use" as const, id: p.id, name: p.name, input: p.input };
        case "tool_result":
          return { type: "tool_result" as const, tool_use_id: p.id, content: p.output, is_error: p.isError ?? false };
      }
    }),
  })) as AnthropicParams["messages"];
}

/**
 * Returns a copy of the messages with a cache breakpoint on the last block of the newest
 * message (written this turn, read next turn) and of the previous request's last message
 * (read this turn). Two breakpoints here plus one on the system prompt stays under the
 * API's limit of four, and the second one keeps a hit even when a turn adds many blocks.
 */
export function withMessageBreakpoints(messages: AnthropicMessage[]): AnthropicMessage[] {
  const marks = new Set([messages.length - 1, messages.length - 3].filter((i) => i >= 0));
  return messages.map((m, i) => {
    if (!marks.has(i) || typeof m.content === "string" || m.content.length === 0) return m;
    const last = m.content.length - 1;
    return { ...m, content: m.content.map((b, j) => (j === last ? { ...b, cache_control: EPHEMERAL } : b)) } as AnthropicMessage;
  });
}

/** The request body. With req.cache the stable prefix (tools, then system) and the newest turns are cache breakpoints. */
export function toAnthropicParams(model: string, req: CompletionRequest): AnthropicParams {
  const cache = req.cache === true;
  const tools = (req.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: { type: "object" as const, ...t.inputSchema },
  }));
  const messages = toAnthropicMessages(req.messages);
  // The API caches tools, then system, then messages. A breakpoint at the end of the system
  // prompt covers the tools too; with no system prompt it goes on the last tool.
  const system = cache && req.system ? [{ type: "text" as const, text: req.system, cache_control: EPHEMERAL }] : req.system;
  const cachedTools = cache && !req.system && tools.length > 0 ? tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: EPHEMERAL } : t)) : tools;
  return {
    model,
    max_tokens: req.maxTokens ?? 8192,
    system,
    messages: cache ? withMessageBreakpoints(messages) : messages,
    ...(cachedTools.length > 0 ? { tools: cachedTools } : {}),
  } as AnthropicParams;
}

/** Maps Anthropic usage; input_tokens is already the uncached part. */
export function anthropicUsage(u: Anthropic.Usage): Usage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    ...(typeof u.cache_read_input_tokens === "number" ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
    ...(typeof u.cache_creation_input_tokens === "number" ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}),
  };
}

export class AnthropicAdapter implements ProviderAdapter {
  private readonly client: Anthropic;
  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 2 });
  }

  async complete(model: string, req: CompletionRequest): Promise<ProviderResult> {
    const params = toAnthropicParams(model, req);
    let res: Anthropic.Message;
    try {
      res = (await this.client.messages.create({ ...params, stream: false }, req.signal ? { signal: req.signal } : undefined)) as Anthropic.Message;
    } catch (err) {
      throw toServiceError("anthropic", err);
    }
    const toolCalls: ToolCall[] = [];
    const text: string[] = [];
    for (const block of res.content) {
      if (block.type === "text") text.push(block.text);
      if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: (block.input ?? {}) as Record<string, unknown> });
    }
    return {
      text: text.join("\n"),
      toolCalls,
      usage: anthropicUsage(res.usage),
      stopReason: String(res.stop_reason ?? "end_turn"),
    };
  }
}
