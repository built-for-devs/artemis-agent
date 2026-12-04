// Google Gemini adapter through @google/genai. https://ai.google.dev/gemini-api/docs/function-calling
import { GoogleGenAI, type Content, type GenerateContentResponseUsageMetadata } from "@google/genai";
import { toServiceError } from "../../errors.ts";
import type { CompletionRequest, Message, ProviderAdapter, ProviderResult, Usage } from "../types.ts";

export function toGeminiContents(messages: Message[]): Content[] {
  return messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: m.content.map((p) => {
      switch (p.type) {
        case "text":
          return { text: p.text };
        case "tool_call":
          return { functionCall: { id: p.id, name: p.name, args: p.input } };
        case "tool_result":
          return { functionResponse: { id: p.id, name: p.name, response: p.isError ? { error: p.output } : { output: p.output } } };
      }
    }),
  }));
}

/**
 * Gemini caches implicitly. promptTokenCount includes the cached part, so it is subtracted.
 * Tool-use prompt tokens are billed as input and thinking tokens as output; both are reported
 * apart from the prompt and candidate counts.
 */
export function geminiUsage(u: GenerateContentResponseUsageMetadata | undefined): Usage {
  const prompt = u?.promptTokenCount ?? 0;
  const cached = u?.cachedContentTokenCount;
  const uncachedPrompt = typeof cached === "number" ? Math.max(0, prompt - cached) : prompt;
  return {
    inputTokens: uncachedPrompt + (u?.toolUsePromptTokenCount ?? 0),
    outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0),
    ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
  };
}

export class GoogleAdapter implements ProviderAdapter {
  private readonly client: GoogleGenAI;
  constructor(apiKey: string) {
    this.client = new GoogleGenAI({ apiKey });
  }

  async complete(model: string, req: CompletionRequest): Promise<ProviderResult> {
    try {
      const res = await this.client.models.generateContent({
        model,
        contents: toGeminiContents(req.messages),
        config: {
          systemInstruction: req.system,
          maxOutputTokens: req.maxTokens ?? 8192,
          ...(req.signal ? { abortSignal: req.signal } : {}),
          ...(req.tools && req.tools.length > 0
            ? {
                tools: [
                  {
                    functionDeclarations: req.tools.map((t) => ({
                      name: t.name,
                      description: t.description,
                      parametersJsonSchema: { type: "object", ...t.inputSchema },
                    })),
                  },
                ],
              }
            : {}),
        },
      });
      const calls = res.functionCalls ?? [];
      return {
        text: res.text ?? "",
        toolCalls: calls.map((c, i) => ({
          id: c.id ?? `call_${i}_${c.name ?? "tool"}`,
          name: c.name ?? "",
          input: (c.args ?? {}) as Record<string, unknown>,
        })),
        usage: geminiUsage(res.usageMetadata),
        stopReason: String(res.candidates?.[0]?.finishReason ?? "STOP"),
      };
    } catch (err) {
      throw toServiceError("google", err);
    }
  }
}
