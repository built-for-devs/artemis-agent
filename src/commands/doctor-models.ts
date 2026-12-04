// doctor: each configured model key is tested with a cheap models-list call to its provider.
// No part of a key is ever printed: only its length.
import type { ArtemisConfig, Provider } from "../config.ts";
import type { FetchLike } from "../connectors/http.ts";
import { timedFetch } from "../connectors/http.ts";
import { TimeoutError } from "../errors.ts";
import { priceFor } from "../gateway/prices.ts";
import { OPENROUTER_BASE_URL } from "../gateway/providers/openai.ts";
import { pickReviewer } from "../review/index.ts";
import type { CheckSink } from "./doctor-checks.ts";

export const PROVIDER_NAMES: Readonly<Record<Provider, string>> = Object.freeze({ anthropic: "Anthropic", openai: "OpenAI", google: "Google", openrouter: "OpenRouter" });

/** The env var a gtm-stack repo reads each key from. */
const KEY_VARS: Readonly<Record<Provider, string>> = Object.freeze({ anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", openrouter: "OPENROUTER_API_KEY" });

/** A request that lists models (or, for OpenRouter, describes the key) and needs a valid key. */
export function modelsRequest(provider: Provider, key: string): { url: string; headers: Record<string, string> } {
  switch (provider) {
    case "anthropic":
      // https://docs.anthropic.com/en/api/models-list
      return { url: "https://api.anthropic.com/v1/models?limit=1", headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } };
    case "openai":
      // https://platform.openai.com/docs/api-reference/models/list
      return { url: "https://api.openai.com/v1/models", headers: { Authorization: `Bearer ${key}` } };
    case "google":
      // https://ai.google.dev/api/models#method:-models.list
      return { url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", headers: { "x-goog-api-key": key } };
    case "openrouter":
      // The models list is public, so check the key itself: https://openrouter.ai/docs/api-reference/api-keys/get-current-key
      return { url: `${OPENROUTER_BASE_URL}/key`, headers: { Authorization: `Bearer ${key}` } };
  }
}

export type KeyResult = { kind: "accepted" } | { kind: "rejected"; status: number } | { kind: "unchecked"; reason: string };

export async function testModelKey(provider: Provider, key: string, opts: { fetch: FetchLike; timeoutMs: number }): Promise<KeyResult> {
  const { url, headers } = modelsRequest(provider, key);
  try {
    const res = await timedFetch(opts.fetch, opts.timeoutMs, provider)(url, { headers });
    if (res.ok) return { kind: "accepted" };
    if (res.status === 401 || res.status === 403) return { kind: "rejected", status: res.status };
    // Google answers 400 API_KEY_INVALID for a bad key.
    if (res.status === 400 && provider === "google" && /API_KEY_INVALID|API key not valid/i.test(await res.text())) return { kind: "rejected", status: 400 };
    return { kind: "unchecked", reason: `${PROVIDER_NAMES[provider]} answered ${res.status}` };
  } catch (err) {
    // Never the error message: fetch echoes a malformed header value, which is the key.
    return { kind: "unchecked", reason: err instanceof TimeoutError ? `no answer within ${opts.timeoutMs} ms` : `the request failed (${err instanceof Error ? err.name : "error"})` };
  }
}

/** Model prices, then each key: present, its length, and whether the provider accepts it. */
export async function checkModels(add: CheckSink, config: ArtemisConfig, deps: { fetch: FetchLike }): Promise<void> {
  const main = config.models.provider;
  const name = PROVIDER_NAMES[main];
  for (const tier of ["design", "draft", "judge"] as const) {
    const model = config.models[tier];
    try {
      priceFor(model, config.models.prices);
      add(main, `${tier} model`, "ok", `${model}, price known`);
    } catch {
      add(main, `${tier} model`, "fail", `No price for ${model}, so spend caps can't be enforced and jobs won't run. Use a model the agent knows, or add its price under models.prices.`);
    }
  }
  const keys = Object.entries(config.models.keys).filter((e): e is [Provider, string] => typeof e[1] === "string" && e[1].length > 0);
  const reviewer = pickReviewer(config, keys.map(([p]) => p));
  // Jobs call the main provider, and reviews call the reviewer's; any other key is spare.
  const used = new Set<Provider>([main, reviewer.provider]);
  for (const [provider, key] of keys) {
    const label = PROVIDER_NAMES[provider];
    const size = `set (${key.length} chars)`;
    const spare = used.has(provider) ? "" : `No job uses ${label}, so nothing fails, but `;
    const level = used.has(provider) ? "fail" : "warn";
    if (/\s/.test(key)) {
      add(provider, "model key", level, `${spare}${KEY_VARS[provider]} has a space or line break in it, so ${label} will refuse it. Copy the key again, with nothing around it.`);
      continue;
    }
    const result = await testModelKey(provider, key, { fetch: deps.fetch, timeoutMs: config.http.timeoutMs });
    if (result.kind === "accepted") add(provider, "model key", "ok", `${size}, ${label} accepted it`);
    else if (result.kind === "rejected") {
      add(provider, "model key", level, `${label} rejected the key (${result.status}). ${spare ? `${spare}remove or replace it` : `Jobs that use ${label} will fail. Create a new key and set ${KEY_VARS[provider]}`}.`);
    } else add(provider, "model key", "warn", `${size}, but doctor couldn't check it: ${result.reason}. Run doctor again later.`);
  }
  if (reviewer.crossProvider) {
    add("models", "reviews", "ok", `Drafts are reviewed by ${PROVIDER_NAMES[reviewer.provider]} (${reviewer.model}), not ${name}, because that key is set. ${PROVIDER_NAMES[reviewer.provider]} is billed for reviews and sees the drafts.`);
  }
}
