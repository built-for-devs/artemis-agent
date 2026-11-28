// Anthropic Messages API adapter. https://docs.anthropic.com/en/api/messages
import Anthropic from "@anthropic-ai/sdk";
import { toServiceError } from "../../errors.ts";
import type { CompletionRequest, Message, ProviderAdapter, ProviderResult, ToolCall } from "../types.ts";

type AnthropicParams = Parameters<Anthropic["messages"]["create"]>[0];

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

export class AnthropicAdapter implements ProviderAdapter {
  private readonly client: Anthropic;
  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 2 });
  }

  async complete(model: string, req: CompletionRequest): Promise<ProviderResult> {
    const params = {
      model,
      max_tokens: req.maxTokens ?? 8192,
      system: req.system,
      messages: toAnthropicMessages(req.messages),
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: { type: "object" as const, ...t.inputSchema },
            })),
          }
        : {}),
    } as AnthropicParams;
    let res: Anthropic.Message;
    try {
      res = (await this.client.messages.create({ ...params, stream: false })) as Anthropic.Message;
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
      usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens },
      stopReason: String(res.stop_reason ?? "end_turn"),
    };
  }
}
