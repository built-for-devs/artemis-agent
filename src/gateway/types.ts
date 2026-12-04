// Provider-neutral message format used by every gateway caller.
import type { Provider } from "../config.ts";

export type Tier = "design" | "draft" | "judge";

export type Part =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; output: string; isError?: boolean };

export interface Message {
  role: "user" | "assistant";
  content: Part[];
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CompletionRequest {
  tier: Tier;
  system: string;
  messages: Message[];
  tools?: ToolDef[];
  maxTokens?: number;
  /** Overrides used by review for a cross-provider pass. */
  provider?: Provider;
  model?: string;
  /** Label for the trace, e.g. "agent-loop", "score", "review". */
  purpose?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

/** What a provider adapter returns. */
export interface ProviderResult {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  stopReason: string;
}

export interface CompletionResult extends ProviderResult {
  provider: Provider;
  model: string;
  costUsd: number;
  /** True when the provider stopped because the output reached maxTokens (see wasCutOff); missing means false. */
  cutOff?: boolean;
}

/**
 * Stop reasons that mean the output hit its token limit: Anthropic "max_tokens" (and
 * "model_context_window_exceeded"), OpenAI and OpenRouter "length", Google "MAX_TOKENS".
 */
const CUT_OFF_STOP_REASONS = new Set(["max_tokens", "model_context_window_exceeded", "length", "MAX_TOKENS"]);

/** True when a provider's stop reason says the output was cut off at the token limit. */
export function wasCutOff(stopReason: string): boolean {
  return CUT_OFF_STOP_REASONS.has(stopReason);
}

export interface CallTrace {
  purpose: string;
  tier: Tier;
  provider: Provider;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  ms: number;
  /** The provider's stop reason, as it sent it. */
  stopReason: string;
}

export interface ProviderAdapter {
  complete(model: string, req: CompletionRequest): Promise<ProviderResult>;
}

export function textOf(parts: Part[]): string {
  return parts
    .filter((p): p is Extract<Part, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}
