// A call whose reply must arrive whole (JSON a step parses). When the provider stops at the
// token limit, the call is retried once with a higher limit; a second cut-off is a clear error
// rather than an "unterminated JSON" further on.
import { OutputCutOffError } from "../errors.ts";
import type { Gateway } from "./index.ts";
import type { CompletionRequest, CompletionResult } from "./types.ts";

export interface WholeOptions {
  /** Names the step in the error, e.g. "scoring step". */
  step: string;
  /** The limit for the one retry; must be higher than the request's maxTokens. */
  retryMaxTokens: number;
  /** Return the second reply even when it is cut off too (for free text read line by line). */
  keepCutOff?: boolean;
}

export async function completeWhole(gateway: Gateway, req: CompletionRequest & { maxTokens: number }, opts: WholeOptions): Promise<CompletionResult> {
  const first = await gateway.complete(req);
  if (!first.cutOff) return first;
  const second = await gateway.complete({ ...req, maxTokens: Math.max(opts.retryMaxTokens, req.maxTokens) });
  if (!second.cutOff || opts.keepCutOff) return second;
  throw new OutputCutOffError(opts.step, Math.max(opts.retryMaxTokens, req.maxTokens));
}
