// The only module that imports provider SDKs. complete() picks the model for a tier,
// enforces the per-job and per-day spend caps, prices every call, and traces it.
import type { ArtemisConfig, Provider } from "../config.ts";
import { ConfigError, SpendCapError } from "../errors.ts";
import type { Telemetry } from "../telemetry/index.ts";
import { realSleep, withBackoff, type Sleep } from "../util/backoff.ts";
import { costOf, priceFor } from "./prices.ts";
import { createHash } from "node:crypto";
import { loggableMessages } from "./redact.ts";
import { AnthropicAdapter } from "./providers/anthropic.ts";
import { GoogleAdapter } from "./providers/google.ts";
import { OPENROUTER_BASE_URL, OpenAIAdapter } from "./providers/openai.ts";
import { wasCutOff, type CallTrace, type CompletionRequest, type CompletionResult, type ProviderAdapter, type Usage } from "./types.ts";
import { summarizeUsage, type UsageEntry } from "./usage.ts";

export * from "./types.ts";
export * from "./usage.ts";

export type AdapterFactory = (provider: Provider, key: string) => ProviderAdapter;

export const defaultAdapterFactory: AdapterFactory = (provider, key) => {
  switch (provider) {
    case "anthropic":
      return new AnthropicAdapter(key);
    case "openai":
      return new OpenAIAdapter(key);
    case "openrouter":
      return new OpenAIAdapter(key, { baseURL: OPENROUTER_BASE_URL, service: "openrouter" });
    case "google":
      return new GoogleAdapter(key);
  }
};

/** How long a run has left, where the host stops the function outright (see runner/deadline.ts). */
export interface CallLimit {
  remainingMs(): number;
  /** The error for a call the run has no time left to make or finish; `purpose` names the call. */
  stopError(purpose: string): Error;
}

export interface GatewayOptions {
  config: ArtemisConfig;
  /** Spend already recorded today in Quiver (spend("day")) when the run started. */
  daySpentUsd?: number;
  /** Override the job cap (carry-out shares the job cap per decision). */
  perJobUsd?: number;
  telemetry?: Telemetry;
  adapterFactory?: AdapterFactory;
  /** Waits between 429 retries (1 then 5 minutes). */
  sleep?: Sleep;
  /** Epoch ms the run must finish by; a 429 wait that would cross it is not taken. */
  deadline?: number;
  /** Holds every call to the run's time left: none starts after it, and a running one is aborted at it. */
  callLimit?: CallLimit;
  now?: () => number;
}

export class Gateway {
  readonly traces: CallTrace[] = [];
  private readonly config: ArtemisConfig;
  private daySpentUsd: number;
  private readonly perJobUsd: number;
  private readonly telemetry: Telemetry | undefined;
  private readonly factory: AdapterFactory;
  private readonly adapters = new Map<Provider, ProviderAdapter>();
  private readonly sleep: Sleep;
  private readonly deadline: number | undefined;
  private readonly callLimit: CallLimit | undefined;
  private readonly clock: () => number;

  constructor(opts: GatewayOptions) {
    this.sleep = opts.sleep ?? realSleep;
    this.deadline = opts.deadline;
    this.callLimit = opts.callLimit;
    this.clock = opts.now ?? Date.now;
    this.config = opts.config;
    this.daySpentUsd = opts.daySpentUsd ?? 0;
    this.perJobUsd = opts.perJobUsd ?? opts.config.models.spend.perJobUsd;
    this.telemetry = opts.telemetry;
    this.factory = opts.adapterFactory ?? defaultAdapterFactory;
  }

  /** Paid calls outside the model (treg_call), counted toward the same caps. */
  readonly externalCosts: { purpose: string; costUsd: number }[] = [];

  get costUsd(): number {
    return this.traces.reduce((sum, t) => sum + t.costUsd, 0) + this.externalCosts.reduce((sum, c) => sum + c.costUsd, 0);
  }

  /** Records a non-model cost; throws SpendCapError when it crossed a cap. */
  recordCost(purpose: string, costUsd: number): void {
    this.externalCosts.push({ purpose, costUsd });
    this.telemetry?.log.event("spend.external", { purpose, cost_usd: costUsd });
    this.checkCaps();
  }

  /**
   * Spend made elsewhere today since this gateway opened (a job carry-out ran), counted toward
   * the day cap from now on. Not part of this gateway's own cost.
   */
  addDaySpend(usd: number): void {
    if (Number.isFinite(usd) && usd > 0) this.daySpentUsd += usd;
  }

  /** Room left under the tighter of the two caps. */
  remainingUsd(): number {
    const job = this.costUsd;
    return Math.max(0, Math.min(this.perJobUsd - job, this.config.models.spend.perDayUsd - (this.daySpentUsd + job)));
  }

  /** Uncached input and output; cached input is on each trace row (cacheReadTokens, cacheWriteTokens). */
  get tokens(): { input: number; output: number } {
    return this.traces.reduce(
      (acc, t) => ({ input: acc.input + t.inputTokens, output: acc.output + t.outputTokens }),
      { input: 0, output: 0 },
    );
  }

  /** Model calls so far, one entry per (provider, model, tier): the run's `usage`. */
  get usage(): UsageEntry[] {
    return summarizeUsage(this.traces);
  }

  /** Providers that have a key in config. */
  availableProviders(): Provider[] {
    return (Object.entries(this.config.models.keys) as [Provider, string | undefined][])
      .filter(([, key]) => Boolean(key))
      .map(([p]) => p);
  }

  /** The config's output token cap for the model a request would use (models.maxOutput), if any. */
  outputCap(req: Pick<CompletionRequest, "tier" | "model">): number | undefined {
    return this.config.models.maxOutput?.[this.modelFor(req)];
  }

  modelFor(req: Pick<CompletionRequest, "tier" | "model">): string {
    return req.model ?? this.config.models[req.tier];
  }

  /** Throws SpendCapError when either cap has been reached. */
  checkCaps(): void {
    const job = this.costUsd;
    if (job >= this.perJobUsd) throw new SpendCapError("job", this.perJobUsd, job);
    const day = this.daySpentUsd + job;
    if (day >= this.config.models.spend.perDayUsd) throw new SpendCapError("day", this.config.models.spend.perDayUsd, day);
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const provider = req.provider ?? this.config.models.provider;
    const model = this.modelFor(req);
    const price = priceFor(model, this.config.models.prices);
    this.checkCaps();
    const adapter = this.adapterFor(provider);
    const purpose = req.purpose ?? "complete";
    const limit = this.callLimit;
    const run = async (): Promise<CompletionResult> => {
      if (limit && limit.remainingMs() <= 0) throw limit.stopError(purpose);
      const started = Date.now();
      // A 429 backs off 1 then 5 minutes, then fails the run (which raises a decision).
      const res = await this.withinLimit(purpose, () => this.recordAborted({ req, provider, model, price, purpose, started }), (signal) => withBackoff(() => adapter.complete(model, signal ? { ...req, signal } : req), {
        sleep: this.sleep,
        canWait: (ms) => (this.deadline === undefined || this.clock() + ms < this.deadline) && (limit === undefined || ms < limit.remainingMs()),
        onWait: (ms, attempt) => this.telemetry?.log.event("gateway.backoff", { provider, wait_ms: ms, attempt }, "warn"),
      }));
      const costUsd = costOf(res.usage, price);
      const traceRow: CallTrace = {
        purpose,
        tier: req.tier,
        provider,
        model,
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        costUsd,
        ms: Date.now() - started,
        stopReason: res.stopReason,
        ...cacheFields(res.usage),
      };
      this.traces.push(traceRow);
      this.telemetry?.log.event("gateway.call", {
        ...traceRow,
        ...(this.config.logs.content ? contentFields(req, res.text) : sizeFields(req, res.text)),
        tool_calls: res.toolCalls.map((c) => c.name),
      });
      return { ...res, provider, model, costUsd, cutOff: wasCutOff(res.stopReason) };
    };
    const result = this.telemetry
      ? await this.telemetry.span("gateway.complete", { "gen_ai.request.model": model, "artemis.tier": req.tier, "artemis.purpose": purpose }, async (span) => {
          const r = await run();
          span.setAttributes({
            "gen_ai.usage.input_tokens": r.usage.inputTokens,
            "gen_ai.usage.output_tokens": r.usage.outputTokens,
            "artemis.cost_usd": r.costUsd,
            "gen_ai.system": provider,
            ...(r.usage.cacheReadTokens !== undefined ? { "gen_ai.usage.cache_read_tokens": r.usage.cacheReadTokens } : {}),
            ...(r.usage.cacheWriteTokens !== undefined ? { "gen_ai.usage.cache_write_tokens": r.usage.cacheWriteTokens } : {}),
          });
          return r;
        })
      : await run();
    // Crossing a cap fails the job here; the runner turns it into a decision.
    this.checkCaps();
    return result;
  }

  /**
   * Runs one call (with its retries and waits) and gives up when the run's time is gone: the
   * provider's request is told to abort, and the call fails with the run's own stop error.
   * Without a limit the call runs as it always did.
   */
  private async withinLimit<T>(purpose: string, onAbort: () => void, call: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    const limit = this.callLimit;
    if (!limit) return call();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        onAbort();
        reject(limit.stopError(purpose));
      }, Math.max(0, limit.remainingMs()));
      timer.unref?.();
    });
    const running = call(controller.signal);
    // If the time runs out first, the call's own failure (the abort) is not reported twice.
    running.catch(() => undefined);
    try {
      return await Promise.race([running, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A call given up on at the run's deadline was probably billed for its input. Its input tokens
   * are estimated from the request (no output), priced like any call, and counted toward the caps.
   */
  private recordAborted(c: { req: CompletionRequest; provider: Provider; model: string; price: ReturnType<typeof priceFor>; purpose: string; started: number }): void {
    const chars = c.req.system.length + JSON.stringify(c.req.messages).length + JSON.stringify(c.req.tools ?? []).length;
    const usage: Usage = { inputTokens: Math.ceil(chars / 4), outputTokens: 0 };
    const row: CallTrace = {
      purpose: c.purpose,
      tier: c.req.tier,
      provider: c.provider,
      model: c.model,
      inputTokens: usage.inputTokens,
      outputTokens: 0,
      costUsd: costOf(usage, c.price),
      ms: Date.now() - c.started,
      stopReason: "aborted",
      aborted: true,
    };
    this.traces.push(row);
    this.telemetry?.log.event("gateway.call", { ...row, tool_calls: [] }, "warn");
  }

  private adapterFor(provider: Provider): ProviderAdapter {
    const existing = this.adapters.get(provider);
    if (existing) return existing;
    const key = this.config.models.keys[provider];
    if (!key) throw new ConfigError(`no key for provider ${provider} in config.models.keys`);
    const adapter = this.factory(provider, key);
    this.adapters.set(provider, adapter);
    return adapter;
  }
}

/** Cached-token counts for the trace row, present only when the provider reported them. */
function cacheFields(usage: Usage): Pick<CallTrace, "cacheReadTokens" | "cacheWriteTokens"> {
  return {
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
  };
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** logs.content: true — the prompt and output themselves (connector tool results still omitted). */
function contentFields(req: CompletionRequest, output: string): Record<string, unknown> {
  return { system: req.system, messages: loggableMessages(req.messages), output };
}

/** The default: sizes and hashes, enough to tell calls apart without their text. */
function sizeFields(req: CompletionRequest, output: string): Record<string, unknown> {
  const messages = JSON.stringify(loggableMessages(req.messages));
  return {
    system_chars: req.system.length,
    system_sha256: sha256(req.system),
    messages_count: req.messages.length,
    messages_chars: messages.length,
    messages_sha256: sha256(messages),
    output_chars: output.length,
    output_sha256: sha256(output),
  };
}
