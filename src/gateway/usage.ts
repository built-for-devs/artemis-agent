// Model usage per run: one entry per (provider, model, tier), summed from the gateway's
// call traces (or from the gateway.call lines of a run log). This is the `usage` array the
// runner prints and sends with run_finished.

export interface UsageEntry {
  provider: string;
  model: string;
  tier: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  /** Prompt-cache tokens, present only when non-zero. */
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  /** Calls given up on at the run's deadline, with estimated input tokens and no output; present only when non-zero. */
  aborted_calls?: number;
}

/** What one model call contributes: a gateway trace or a parsed gateway.call log line. */
export interface UsageCall {
  provider: string;
  model: string;
  tier: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Set by providers with prompt caching; read with `?? 0` so traces without them still sum. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  aborted?: boolean;
}

/** Quiver accepts at most this many entries, each string at most MAX_FIELD_CHARS. */
export const MAX_USAGE_ENTRIES = 20;
const MAX_FIELD_CHARS = 100;

const count = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
const money = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
const field = (s: unknown): string => String(s ?? "unknown").slice(0, MAX_FIELD_CHARS) || "unknown";

/** Sums calls by (provider, model, tier); most expensive first, at most 20 entries. */
export function summarizeUsage(calls: readonly UsageCall[]): UsageEntry[] {
  const by = new Map<string, UsageEntry>();
  for (const c of calls) {
    const provider = field(c.provider);
    const model = field(c.model);
    const tier = field(c.tier);
    const key = `${provider}\n${model}\n${tier}`;
    const prev = by.get(key) ?? { provider, model, tier, calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 };
    by.set(key, {
      ...prev,
      calls: prev.calls + 1,
      input_tokens: prev.input_tokens + count(c.inputTokens),
      output_tokens: prev.output_tokens + count(c.outputTokens),
      cost_usd: prev.cost_usd + money(c.costUsd),
      cache_read_tokens: (prev.cache_read_tokens ?? 0) + count(c.cacheReadTokens ?? 0),
      cache_write_tokens: (prev.cache_write_tokens ?? 0) + count(c.cacheWriteTokens ?? 0),
      aborted_calls: (prev.aborted_calls ?? 0) + (c.aborted ? 1 : 0),
    });
  }
  return [...by.values()]
    .map(finalize)
    .sort((a, b) => b.cost_usd - a.cost_usd)
    .slice(0, MAX_USAGE_ENTRIES);
}

/** Adds usage arrays together (several runs of one job), keeping the same shape and cap. */
export function mergeUsage(lists: readonly (readonly UsageEntry[])[]): UsageEntry[] {
  const by = new Map<string, UsageEntry>();
  for (const e of lists.flat()) {
    const key = `${e.provider}\n${e.model}\n${e.tier}`;
    const prev: UsageEntry = by.get(key) ?? { provider: e.provider, model: e.model, tier: e.tier, calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 };
    by.set(key, {
      ...prev,
      calls: prev.calls + count(e.calls),
      input_tokens: prev.input_tokens + count(e.input_tokens),
      output_tokens: prev.output_tokens + count(e.output_tokens),
      cost_usd: prev.cost_usd + money(e.cost_usd),
      cache_read_tokens: (prev.cache_read_tokens ?? 0) + count(e.cache_read_tokens ?? 0),
      cache_write_tokens: (prev.cache_write_tokens ?? 0) + count(e.cache_write_tokens ?? 0),
      aborted_calls: (prev.aborted_calls ?? 0) + count(e.aborted_calls),
    });
  }
  return [...by.values()]
    .map(finalize)
    .sort((a, b) => b.cost_usd - a.cost_usd)
    .slice(0, MAX_USAGE_ENTRIES);
}

/** A usage array read back from Quiver or a finding; null when the value is not one. */
export function parseUsage(raw: unknown): UsageEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const rows = raw.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null && typeof (e as Record<string, unknown>)["model"] === "string");
  return rows.map((e) =>
    finalize({
      provider: field(e["provider"]),
      model: field(e["model"]),
      tier: field(e["tier"]),
      calls: count(e["calls"]),
      input_tokens: count(e["input_tokens"]),
      output_tokens: count(e["output_tokens"]),
      cost_usd: money(e["cost_usd"]),
      cache_read_tokens: count(e["cache_read_tokens"]),
      cache_write_tokens: count(e["cache_write_tokens"]),
      aborted_calls: count(e["aborted_calls"]),
    }),
  );
}

/** The gateway.call lines of a run log (JSON lines) as usage calls. Unparseable lines are skipped. */
export function usageCallsFromLog(text: string): UsageCall[] {
  const calls: UsageCall[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"gateway.call"')) continue;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (r["event"] !== "gateway.call") continue;
      calls.push({
        provider: String(r["provider"] ?? "unknown"),
        model: String(r["model"] ?? "unknown"),
        tier: String(r["tier"] ?? "unknown"),
        inputTokens: count(r["inputTokens"]),
        outputTokens: count(r["outputTokens"]),
        costUsd: money(r["costUsd"]),
        cacheReadTokens: count(r["cacheReadTokens"]),
        cacheWriteTokens: count(r["cacheWriteTokens"]),
        ...(r["aborted"] === true ? { aborted: true } : {}),
      });
    } catch {
      // A torn line (the process stopped mid-write) carries nothing we can count.
    }
  }
  return calls;
}

/** Rounds cost to 6 decimals and drops cache counts that are zero. */
function finalize(e: UsageEntry): UsageEntry {
  const { cache_read_tokens: read, cache_write_tokens: write, aborted_calls: aborted, ...rest } = e;
  return { ...rest, cost_usd: roundUsd(rest.cost_usd), ...(read ? { cache_read_tokens: read } : {}), ...(write ? { cache_write_tokens: write } : {}), ...(aborted ? { aborted_calls: aborted } : {}) };
}

export function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
