// Treg data adapter: one REST front for every paid data provider, so the agent holds no
// provider keys. https://treg.to/call/<provider>/<path> with X-Treg-Token (plus X-Treg-Org
// for a personal sign-in token). Method, query and body pass through unchanged.
// An unknown path is a 404 with X-Treg-Error: 1; a priced call without credit is a 402
// payment challenge (treated as an auth failure: the team's billing needs fixing).
// https://treg.to/llms.txt
import { AuthError, parseRetryAfter, RateLimitError } from "../../errors.ts";
import { DEFAULT_TIMEOUT_MS, timedFetch, type FetchLike } from "../../connectors/http.ts";

export const TREG_BASE = "https://treg.to/call";

/** Provider paths the agent calls, written in (catalog discovery is MCP and CLI only). */
export const TREG_PATHS = Object.freeze({
  /** Google organic SERP with AI Overview (load_async_ai_overview: true). https://docs.dataforseo.com/v3/serp/google/organic/live/advanced/ */
  googleOrganic: "dataforseo/serp/google/organic/live/advanced",
  /** Google AI Mode; Treg catalog id dataforseo.x.serp-google-ai-mode-live-advanced. https://docs.dataforseo.com/v3/serp/google/ai_mode/live/advanced/ */
  googleAiMode: "dataforseo/serp/google/ai_mode/live/advanced",
});

/** The per-call ceiling sent as X-Treg-Route-Max-Cost when the caller gives none (USD). */
export const TREG_DEFAULT_MAX_COST_USD = 0.05;

/**
 * Catalog prices (USD per call) for written-in paths, used only when a response carries no
 * X-Treg-Cost-Micro. From the plugin adapter's example calls (adapters/treg/references).
 */
export const TREG_PRICES: Readonly<Record<string, number>> = Object.freeze({
  [TREG_PATHS.googleOrganic]: 0.006,
});

/** What a call cost: the X-Treg-Cost-Micro header, else the catalog price, else the ceiling sent. */
export function tregPriceUsd(path: string, costMicroHeader: string | null, ceilingUsd: number): number {
  const micro = Number(costMicroHeader);
  if (costMicroHeader !== null && costMicroHeader !== "" && Number.isFinite(micro) && micro >= 0) return micro / 1_000_000;
  return TREG_PRICES[path.replace(/^\/+/, "")] ?? ceilingUsd;
}

export interface TregCall {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string>;
  body?: unknown;
  /** Hard ceiling for this call (X-Treg-Route-Max-Cost); Treg refuses a call whose reservation exceeds it. */
  maxCostUsd?: number;
}

export interface TregResponse {
  status: number;
  body: unknown;
  /** What Treg charged (or reserved) for the call, in USD. */
  costUsd: number;
}

export class TregClient {
  private readonly token: string;
  private readonly org: string | undefined;
  private readonly f: FetchLike;
  constructor(opts: { token: string; org?: string; fetch?: FetchLike; timeoutMs?: number }) {
    this.token = opts.token;
    this.org = opts.org;
    this.f = timedFetch(opts.fetch ?? fetch, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, "treg");
  }

  url(path: string, query?: Record<string, string>): string {
    const clean = path.replace(/^\/+/, "");
    if (!/^[a-z0-9][a-z0-9_-]*\/[\w./-]+$/i.test(clean) || clean.includes("..")) {
      throw new Error(`treg path "${path}" must be <provider>/<path>`);
    }
    const qs = query && Object.keys(query).length > 0 ? `?${new URLSearchParams(query).toString()}` : "";
    return `${TREG_BASE}/${clean}${qs}`;
  }

  async call(path: string, call: TregCall = {}): Promise<TregResponse> {
    const method = call.method ?? (call.body === undefined ? "GET" : "POST");
    const ceiling = call.maxCostUsd ?? TREG_DEFAULT_MAX_COST_USD;
    const res = await this.f(this.url(path, call.query), {
      method,
      headers: {
        "X-Treg-Token": this.token,
        "X-Treg-Route-Max-Cost": String(Number(ceiling.toFixed(6))),
        ...(this.org ? { "X-Treg-Org": this.org } : {}),
        ...(call.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (res.status === 401 || res.status === 403 || res.status === 402) {
      throw new AuthError("treg", res.status, `auth treg: ${res.status}`);
    }
    if (res.status === 429) throw new RateLimitError("treg", parseRetryAfter(res.headers.get("retry-after")));
    if (res.status === 404 && res.headers.get("x-treg-error") === "1") {
      throw new Error(`treg: no catalog tool for ${path}`);
    }
    return { status: res.status, body, costUsd: tregPriceUsd(path, res.headers.get("x-treg-cost-micro"), ceiling) };
  }

  /**
   * Reachability check for doctor: a GET on each written-in path. Reachable means Treg routed
   * it to a provider (any status except Treg's own 404 with X-Treg-Error: 1).
   */
  async checkPaths(paths: string[] = Object.values(TREG_PATHS)): Promise<{ path: string; ok: boolean; detail: string }[]> {
    const out: { path: string; ok: boolean; detail: string }[] = [];
    for (const path of paths) {
      try {
        const res = await this.f(this.url(path), {
          method: "GET",
          headers: { "X-Treg-Token": this.token, ...(this.org ? { "X-Treg-Org": this.org } : {}) },
        });
        if (res.status === 401 || res.status === 403) out.push({ path, ok: false, detail: `auth ${res.status}` });
        else if (res.status === 404 && res.headers.get("x-treg-error") === "1") out.push({ path, ok: false, detail: "not in Treg's catalog" });
        else out.push({ path, ok: true, detail: `routed (${res.status})` });
      } catch (err) {
        out.push({ path, ok: false, detail: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }
}
