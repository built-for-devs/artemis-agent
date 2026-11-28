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
