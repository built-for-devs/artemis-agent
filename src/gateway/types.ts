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
  /**
   * Multi-turn calls that resend the same prefix (the agent loop). Anthropic marks the
   * tools + system prefix and the latest turns for prompt caching (5-minute TTL).
   * OpenAI and Google cache on their own and ignore this.
   */
  cache?: boolean;
  /** Aborts the provider's request: set by the gateway when the run has a deadline, never by callers. */
  signal?: AbortSignal;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface Usage {
  /** Uncached input tokens. Total input = inputTokens + cacheReadTokens + cacheWriteTokens. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from the provider's prompt cache, when it reports them. */
  cacheReadTokens?: number;
  /** Input tokens written to the provider's prompt cache (Anthropic only). */
  cacheWriteTokens?: number;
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
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** The call was given up on at the run's deadline: tokens are an estimate (input only), cost is from them. */
  aborted?: boolean;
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
