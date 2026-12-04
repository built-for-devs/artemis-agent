// A call whose reply must arrive whole (JSON a step parses). When the provider stops at the
// token limit, the call is retried once with a higher limit; a second cut-off is a clear error
// rather than an "unterminated JSON" further on.
import { OutputCutOffError } from "../errors.ts";
import type { Gateway } from "./index.ts";
import type { CompletionRequest, CompletionResult } from "./types.ts";

/**
 * The highest output limit these calls send. Anthropic refuses a non-streaming request whose
 * max_tokens could run past about 21,333 tokens, and these calls do not stream.
 */
export const WHOLE_MAX_TOKENS = 20_000;

export interface WholeOptions {
  /** Names the step in the error, e.g. "scoring step". */
  step: string;
  /** The limit for the one retry; the retry is skipped when the caps leave it no higher than the first. */
  retryMaxTokens: number;
  /** Return the second reply even when it is cut off too (for free text read line by line). */
  keepCutOff?: boolean;
}

export async function completeWhole(gateway: Gateway, req: CompletionRequest & { maxTokens: number }, opts: WholeOptions): Promise<CompletionResult> {
  const cap = Math.min(WHOLE_MAX_TOKENS, gateway.outputCap(req) ?? WHOLE_MAX_TOKENS);
  const firstLimit = Math.min(cap, req.maxTokens);
  const retryLimit = Math.min(cap, Math.max(opts.retryMaxTokens, firstLimit));
  const first = await gateway.complete({ ...req, maxTokens: firstLimit });
  if (!first.cutOff) return first;
  // A retry at the same limit would only be cut off again.
  if (retryLimit <= firstLimit) {
    if (opts.keepCutOff) return first;
    throw new OutputCutOffError(opts.step, firstLimit);
  }
  const second = await gateway.complete({ ...req, maxTokens: retryLimit });
  if (!second.cutOff || opts.keepCutOff) return second;
  throw new OutputCutOffError(opts.step, retryLimit);
}
