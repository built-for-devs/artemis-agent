// USD per million tokens. Every model the gateway calls needs a price so spend caps hold;
// a model missing here and from config.models.prices is refused.
// Sources: https://www.anthropic.com/pricing , https://openai.com/api/pricing/ ,
// https://ai.google.dev/gemini-api/docs/pricing . Override any entry in config.models.prices.
import { ConfigError } from "../errors.ts";
import type { Usage } from "./types.ts";

export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
}

export const PRICE_TABLE: Readonly<Record<string, Price>> = Object.freeze({
  "claude-opus-5-5": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-haiku-5-5": { inputPerMTok: 1, outputPerMTok: 5 },
  "claude-opus-4-5": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-sonnet-4-5": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-haiku-4-5": { inputPerMTok: 1, outputPerMTok: 5 },
  "gpt-5": { inputPerMTok: 1.25, outputPerMTok: 10 },
  "gpt-5-mini": { inputPerMTok: 0.25, outputPerMTok: 2 },
  "gemini-2.5-pro": { inputPerMTok: 1.25, outputPerMTok: 10 },
  "gemini-2.5-flash": { inputPerMTok: 0.3, outputPerMTok: 2.5 },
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

export function costOf(usage: Usage, price: Price): number {
  return (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1_000_000;
}
