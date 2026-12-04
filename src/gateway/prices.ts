// USD per million tokens. Every model the gateway calls needs a price so spend caps hold;
// a model missing here and from config.models.prices is refused.
// Sources: https://www.anthropic.com/pricing , https://openai.com/api/pricing/ ,
// https://ai.google.dev/gemini-api/docs/pricing . Override any entry in config.models.prices.
//
// Cached input: Anthropic bills a cache read at 0.1x input and a 5-minute cache write at
// 1.25x input. OpenAI bills cached input at 0.1x for the gpt-5 family and has no write charge.
// Google is priced here at 0.25x input for cached tokens, a deliberately conservative
// multiplier (check the current Gemini page and override in config.models.prices).
import { ConfigError } from "../errors.ts";
import type { Usage } from "./types.ts";

export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Cached input read. Defaults to inputPerMTok (no discount assumed). */
  cacheReadPerMTok?: number | undefined;
  /** Cached input write. Defaults to inputPerMTok x CACHE_WRITE_FALLBACK. */
  cacheWritePerMTok?: number | undefined;
}

/** Write rate assumed for a price with no cacheWritePerMTok: Anthropic's 5-minute write, the dearest. */
export const CACHE_WRITE_FALLBACK = 1.25;

export const PRICE_TABLE: Readonly<Record<string, Price>> = Object.freeze({
  "claude-opus-5-5": { inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25 },
  "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 },
  "claude-haiku-5-5": { inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 },
  "claude-opus-4-5": { inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25 },
  "claude-sonnet-4-5": { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 },
  "claude-haiku-4-5": { inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 },
  "gpt-5": { inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: 0.125, cacheWritePerMTok: 1.25 },
  "gpt-5-mini": { inputPerMTok: 0.25, outputPerMTok: 2, cacheReadPerMTok: 0.025, cacheWritePerMTok: 0.25 },
  "gemini-2.5-pro": { inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: 0.3125, cacheWritePerMTok: 1.25 },
  "gemini-2.5-flash": { inputPerMTok: 0.3, outputPerMTok: 2.5, cacheReadPerMTok: 0.075, cacheWritePerMTok: 0.3 },
});

/** Default reviewer model per provider, used for a cross-provider pass when config.models.review is unset. */
export const DEFAULT_REVIEW_MODEL: Readonly<Record<string, string>> = Object.freeze({
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-5",
  google: "gemini-2.5-pro",
});

export function priceFor(model: string, overrides: Record<string, Price> = {}): Price {
  // OpenRouter model ids carry a vendor prefix ("anthropic/claude-sonnet-5-5").
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  const price = overrides[model] ?? overrides[bare] ?? PRICE_TABLE[model] ?? PRICE_TABLE[bare];
  if (!price) throw new ConfigError(`no price for model ${model}; add it to config.models.prices`);
  return price;
}

/** USD for one call: uncached input, output, and cached input read and written. */
export function costOf(usage: Usage, price: Price): number {
  const readRate = price.cacheReadPerMTok ?? price.inputPerMTok;
  const writeRate = price.cacheWritePerMTok ?? price.inputPerMTok * CACHE_WRITE_FALLBACK;
  return (
    (usage.inputTokens * price.inputPerMTok +
      usage.outputTokens * price.outputPerMTok +
      (usage.cacheReadTokens ?? 0) * readRate +
      (usage.cacheWriteTokens ?? 0) * writeRate) /
    1_000_000
  );
}
