// Quiver MCP client. Exposes typed calls for run state, decisions, dedupe, spend and
// metrics, and a guarded generic call for the model's tools. Context is read-only: the
// forbidden tools are filtered from every list and refused on every call.
import { z } from "zod";
import { AuthError, ForbiddenToolError, HostDeadlineError, QuiverToolError, QuiverUnreachableError, RateLimitError, statusOf, TimeoutError } from "../errors.ts";
import { realSleep, withBackoff, type Sleep } from "../util/backoff.ts";
import type { UsageEntry } from "../gateway/usage.ts";
import { isForbidden } from "./tools.ts";
import { connectHttp, type McpConnection, type ToolInfo } from "./transport.ts";

export const DecisionSchema = z
  .object({
    id: z.string(),
    type: z.enum(["yes_no", "pick_one", "answer", "yes_with_changes"]),
    question: z.string().default(""),
    status: z.enum(["pending", "answered", "done", "failed"]),
    created_by: z.string().nullish(),
    skill: z.string().nullish(),
    recommend: z.string().nullish(),
    score: z.number().nullish(),
    options: z.array(z.unknown()).nullish(),
    action: z
      .object({ skill: z.string(), params: z.record(z.string(), z.unknown()).default({}) })
      .nullish(),
    answer: z
      .object({ choice: z.unknown().optional(), text: z.string().nullish(), note: z.string().nullish() })
      .nullish(),
    answered_at: z.string().nullish(),
    created_at: z.string().nullish(),
    completed_at: z.string().nullish(),
    result_url: z.string().nullish(),
  })
  .loose();
export type Decision = z.infer<typeof DecisionSchema>;

export interface NewDecision {
  type: "yes_no" | "pick_one" | "answer" | "yes_with_changes";
  question: string;
  summary?: string;
  artifact_id?: string;
  evidence_url?: string;
  recommend?: string;
  reason?: string;
  score?: number;
  options?: string[];
  action?: { skill: string; params: Record<string, unknown> };
  idempotency_key: string;
  created_by: string;
}

/** A pick_one option's key: a lowercase slug of its label. */
export function optionKey(label: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return slug || "option";
}

export type RunStarted =
  | { status: "started"; runId: string; expiredRunIds: string[] }
  | { status: "refused"; reason: string; expiredRunIds: string[] };

/** The job's cadence, which Quiver uses for the already-ran-today refusal. */
export type RunCadence = "daily" | "weekly" | "other";

export function cadenceOf(schedule: string | undefined): RunCadence {
  if (!schedule) return "other";
  const head = schedule.trim().split(/\s+/)[0]?.toLowerCase();
  return head === "daily" || head === "weekly" ? head : "other";
}

export type SpendPeriod = "today" | "7d" | "30d" | "month";

export interface MetricPoint {
  value: number;
  captured_at: string;
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Pulls a list out of `{ key: [...] }`, `{ items: [...] }` or a bare array. */
export function unwrapList(value: unknown, key: string): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    for (const k of [key, "items", "data", "results"]) if (Array.isArray(v[k])) return v[k] as unknown[];
  }
  return [];
}

/** A tool error Quiver returned: from a call the model made, or from the agent's own code. */
export interface ToolErrorEvent {
  tool: string;
  message: string;
  via: "model" | "code";
}
export type ToolErrorListener = (event: ToolErrorEvent) => void;

const RATE_TEXT = /\b(429|too many requests|rate limit(ed)?)\b/i;
const AUTH_TEXT = /\b(401|403|unauthori[sz]ed|forbidden|invalid api key|invalid token)\b/i;
const NETWORK = /(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network|socket hang up|request timed out|timed out after)/i;

export class QuiverClient {
  private readonly conn: McpConnection;
  private toolCache: ToolInfo[] | undefined;
  /** Every tool name actually invoked, for tests and the run log. */
  readonly calls: string[] = [];
  private readonly toolErrorListeners = new Set<ToolErrorListener>();

  private readonly sleep: Sleep;
  /** Whether a 429 wait of ms still fits (set by the run or cycle holding a lock). */
  private canWait: (ms: number) => boolean = () => true;

  constructor(conn: McpConnection, opts: { sleep?: Sleep } = {}) {
    this.conn = conn;
    this.sleep = opts.sleep ?? realSleep;
  }

  /** Milliseconds the next call may take (set by a hosted run so no call outlasts the host's kill); undefined for no limit. */
  private callLimit: (() => number) | undefined;

  /** Holds every call to the time the limit allows: none starts with no time left, and one still running at the limit is given up on. */
  setCallLimit(limit: (() => number) | undefined): void {
    this.callLimit = limit;
  }

  /** Limits 429 waits to what fits before the caller's deadline. */
  setWaitGuard(canWait: (ms: number) => boolean): void {
    this.canWait = canWait;
  }

  static async connect(url: string, key: string, timeoutMs?: number): Promise<QuiverClient> {
    try {
      return new QuiverClient(await connectHttp(url, key, timeoutMs));
    } catch (err) {
      throw QuiverClient.mapError(err);
    }
  }

  static mapError(err: unknown): Error {
    if (err instanceof AuthError || err instanceof QuiverUnreachableError) return err;
    if (err instanceof RateLimitError) return err;
    if (statusOf(err) === 429) return new RateLimitError("quiver", undefined, `rate limited by quiver: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof TimeoutError) return new QuiverUnreachableError(`Quiver unreachable: ${err.message}`, { cause: err });
    const status = statusOf(err);
    const message = err instanceof Error ? err.message : String(err);
    if (status === 401 || status === 403) return new AuthError("quiver", status, `auth quiver: ${message}`, { cause: err });
    if (/UnauthorizedError/.test(err instanceof Error ? err.name : "")) return new AuthError("quiver", 401, `auth quiver: ${message}`);
    if (NETWORK.test(message) || (status !== undefined && status >= 500)) {
      return new QuiverUnreachableError(`Quiver unreachable: ${message}`, { cause: err });
    }
    return err instanceof Error ? err : new Error(message);
  }

  /** Calls fn with every tool error Quiver returns (bug capture); returns the unsubscribe. */
  onToolError(fn: ToolErrorListener): () => void {
    this.toolErrorListeners.add(fn);
    return () => this.toolErrorListeners.delete(fn);
  }

  /** Tells listeners about a tool error; a listener that throws never breaks the call. */
  private notifyToolError(event: ToolErrorEvent): void {
    for (const fn of this.toolErrorListeners) {
      try {
        fn(event);
      } catch {
        // Bug capture must never change what a tool call returns.
      }
    }
  }

  /** A response Quiver should not have sent: an error for the caller, and a tool error for listeners. */
  private malformed(tool: string, message: string): QuiverToolError {
    this.notifyToolError({ tool, message, via: "code" });
    return new QuiverToolError(tool, message);
  }

  /** Tools the server lists, minus the ones the agent never calls. */
  async listTools(): Promise<ToolInfo[]> {
    if (!this.toolCache) {
      try {
        this.toolCache = await this.conn.listTools();
      } catch (err) {
        throw QuiverClient.mapError(err);
      }
    }
    return this.toolCache.filter((t) => !isForbidden(t.name));
  }

  /** Every tool the server lists, forbidden ones included (doctor uses this to report). */
  async serverToolNames(): Promise<string[]> {
    await this.listTools();
    return (this.toolCache ?? []).map((t) => t.name);
  }

  /**
   * True only with positive evidence of an Agent MCP key: the server lists create_decision and
   * comment_decision and leaves out answer_decision (Quiver hides it from agent keys only). An
   * empty, partial or unreadable list counts as a person's key. Code that comments on a pending
   * decision checks this first, because Quiver takes a person's comment there as their answer.
   */
  async isAgentKey(): Promise<boolean> {
    const names = await this.serverToolNames().catch(() => null);
    if (!names || names.length === 0) return false;
    return names.includes("create_decision") && names.includes("comment_decision") && !names.includes("answer_decision");
  }

  /** Calls a tool. via "model" marks a call the model made (its errors are judged differently by bug capture). */
  async call(name: string, args: Record<string, unknown> = {}, opts: { via?: "model" | "code" } = {}): Promise<unknown> {
    if (isForbidden(name)) throw new ForbiddenToolError(name);
    this.calls.push(name);
    // A 429 backs off 1 then 5 minutes (same policy as carry-out), then fails.
    return withBackoff(() => this.withinLimit(name, () => this.callOnce(name, args, opts.via ?? "code")), { sleep: this.sleep, canWait: (ms) => this.canWait(ms) });
  }

  private async withinLimit<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const limit = this.callLimit;
    if (!limit) return fn();
    const ms = limit();
    if (ms <= 0) throw new HostDeadlineError(`Quiver call ${name} skipped: too little time left before the host's limit.`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HostDeadlineError(`Quiver call ${name} did not answer before the host's limit.`)), ms);
      timer.unref?.();
    });
    const running = fn();
    running.catch(() => undefined);
    try {
      return await Promise.race([running, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async callOnce(name: string, args: Record<string, unknown>, via: "model" | "code"): Promise<unknown> {
    let res;
    try {
      res = await this.conn.callTool(name, args);
    } catch (err) {
      throw QuiverClient.mapError(err);
    }
    if (res.isError) {
      if (AUTH_TEXT.test(res.text)) throw new AuthError("quiver", 403, `auth quiver: ${name}: ${res.text}`);
      if (RATE_TEXT.test(res.text)) throw new RateLimitError("quiver", undefined, `rate limited by quiver: ${name}: ${res.text}`);
      this.notifyToolError({ tool: name, message: res.text || "tool error", via });
      throw new QuiverToolError(name, res.text || "tool error");
    }
    return res.structured ?? parseJson(res.text);
  }

  /** Reads an MCP resource Quiver listed (get_skill's split rubric, example and references). */
  async readResource(uri: string): Promise<string> {
    this.calls.push(`resource:${uri}`);
    try {
      return await this.conn.readResource(uri);
    } catch (err) {
      throw QuiverClient.mapError(err);
    }
  }

  async close(): Promise<void> {
    await this.conn.close().catch(() => undefined);
  }

  // ---- Context and rubrics -------------------------------------------------

  async getContext(): Promise<Record<string, unknown>> {
    const raw = await this.call("get_context");
    const ctx = raw && typeof raw === "object" && "context" in raw ? (raw as { context: unknown }).context : raw;
    return (ctx && typeof ctx === "object" ? ctx : {}) as Record<string, unknown>;
  }

  async getRubric(outputType: string, audience?: string): Promise<unknown> {
    try {
      return await this.call("get_rubric", { output_type: outputType, ...(audience ? { audience } : {}) });
    } catch (err) {
      if (err instanceof QuiverToolError && /not found|no rubric/i.test(err.message)) return null;
      throw err;
    }
  }

  // ---- Run state -------------------------------------------------------------

  async runStarted(job: string, timeoutSec: number, force: boolean, schedule: RunCadence = "other"): Promise<RunStarted> {
    let raw: unknown;
    try {
      // host "runner": Quiver records the run as the runner's and holds the job's lock for it.
      raw = await this.call("run_started", { job, host: "runner", timeout_sec: timeoutSec, schedule, force });
    } catch (err) {
      if (err instanceof QuiverToolError && /refus|already|running|paused|locked/i.test(err.message)) {
        return { status: "refused", reason: err.message, expiredRunIds: [] };
      }
      throw err;
    }
    const r = (raw ?? {}) as Record<string, unknown>;
    const listed = Array.isArray(r["expired_run_ids"]) ? (r["expired_run_ids"] as unknown[]).map(String) : [];
    const single = r["expired_run_id"];
    const expiredRunIds = typeof single === "string" && !listed.includes(single) ? [...listed, single] : listed;
    if (r["refused"] === true || r["status"] === "refused") {
      return { status: "refused", reason: String(r["reason"] ?? "refused"), expiredRunIds };
    }
    const runId = (r["run_id"] ?? r["id"]) as string | undefined;
    if (!runId) throw this.malformed("run_started", `no run_id in response: ${JSON.stringify(raw)}`);
    return { status: "started", runId, expiredRunIds };
  }

  async runFinished(input: {
    runId: string;
    status: "done" | "failed";
    costUsd: number;
    summary: unknown;
    failedStep?: string | null;
    error?: string | null;
    decisionsCreated?: number;
    logUrl?: string;
    /** Model usage, one entry per (provider, model, tier). Older Quivers drop it silently. */
    usage?: readonly UsageEntry[];
  }): Promise<void> {
    await this.call("run_finished", {
      run_id: input.runId,
      status: input.status,
      cost: Number(input.costUsd.toFixed(6)),
      summary: input.summary,
      ...(input.failedStep ? { failed_step: input.failedStep } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.decisionsCreated !== undefined ? { decisions_created: input.decisionsCreated } : {}),
      ...(input.logUrl ? { log_url: input.logUrl } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
    });
  }

  async pauseJob(job: string, reason: string): Promise<void> {
    await this.call("pause_job", { job, reason });
  }

  async resumeJob(job: string): Promise<void> {
    await this.call("resume_job", { job });
  }

  async listJobs(): Promise<{ job: string; paused: boolean; paused_reason: string | null }[]> {
    const raw = await this.call("list_jobs");
    return unwrapList(raw, "jobs").map((j) => {
      const r = j as Record<string, unknown>;
      return { job: String(r["job"] ?? r["name"] ?? ""), paused: r["paused"] === true, paused_reason: (r["paused_reason"] as string | null) ?? null };
    });
  }

  async listRuns(filter: { job?: string; status?: string; limit?: number } = {}): Promise<Record<string, unknown>[]> {
    const raw = await this.call("list_runs", { ...filter });
    return unwrapList(raw, "runs").map((r) => r as Record<string, unknown>);
  }

  /**
   * Quiver Hosted's last_seen: the most recent key recorded for a source, and which of the
   * given keys were already seen ({ last_key, seen }).
   */
  async lastSeen(source: string, keys: string[] = []): Promise<{ lastKey: string | null; seen: string[] }> {
    const raw = (await this.call("last_seen", { source, ...(keys.length > 0 ? { keys } : {}) })) as Record<string, unknown> | null;
    const lastKey = typeof raw?.["last_key"] === "string" ? raw["last_key"] : null;
    return { lastKey, seen: unwrapList(raw?.["seen"], "seen").map(String) };
  }

  async markSeen(source: string, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.call("mark_seen", { source, keys });
  }

  /** Agent spend in USD (Quiver Hosted's periods: today, 7d, 30d, month, UTC). Throws when it cannot be read. */
  async spend(period: SpendPeriod): Promise<number> {
    return (await this.spendDetail(period)).totalUsd;
  }

  /** Spend with Quiver's window start and its split by job (empty when Quiver gives none). */
  async spendDetail(period: SpendPeriod): Promise<{ totalUsd: number; since: string | null; byJob: { job: string; costUsd: number; runs: number }[] }> {
    const raw = (await this.call("spend", { period })) as Record<string, unknown> | number | null;
    const value = typeof raw === "number" ? raw : Number(raw?.["total_usd"] ?? raw?.["cost_usd"]);
    if (!Number.isFinite(value) || value < 0) throw this.malformed("spend", `no total_usd in response: ${JSON.stringify(raw)}`);
    const obj = typeof raw === "object" && raw !== null ? raw : {};
    const since = typeof obj["since"] === "string" ? obj["since"] : null;
    const rows = Array.isArray(obj["by_job"]) ? (obj["by_job"] as unknown[]) : [];
    const byJob = rows
      .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && typeof (r as Record<string, unknown>)["job"] === "string")
      .map((r) => ({ job: String(r["job"]), costUsd: Number(r["costUsd"] ?? r["cost_usd"] ?? 0) || 0, runs: Number(r["runs"] ?? 0) || 0 }));
    return { totalUsd: value, since, byJob };
  }

  // ---- Decisions -------------------------------------------------------------

  async createDecision(d: NewDecision): Promise<string> {
    return (await this.raiseDecision(d)).id;
  }

  /**
   * create_decision with what Quiver said about it: `created` is false when the idempotency key
   * returned an existing decision, and `status` is that decision's status (null when not given).
   */
  async raiseDecision(d: NewDecision): Promise<{ id: string; created: boolean; status: string | null }> {
    // Quiver Hosted's create_decision names the raising skill `skill` and takes
    // pick_one options as { key, label }.
    const { created_by, options, ...rest } = d;
    const args: Record<string, unknown> = { ...rest, skill: created_by };
    if (options) args["options"] = options.map((label) => ({ key: optionKey(label), label }));
    const raw = (await this.call("create_decision", args)) as Record<string, unknown> | null;
    const row = (raw?.["decision"] as Record<string, unknown> | undefined) ?? raw;
    const id = (raw?.["id"] ?? row?.["id"]) as string | undefined;
    if (!id) throw this.malformed("create_decision", `no id in response: ${JSON.stringify(raw)}`);
    const status = row?.["status"] ?? raw?.["status"];
    return { id, created: raw?.["created"] !== false, status: typeof status === "string" ? status : null };
  }

  /** An agent's comment on a decision (never an answer). */
  async commentDecision(id: string, body: string): Promise<void> {
    await this.call("comment_decision", { id, body });
  }

  async listDecisions(filter: { status?: Decision["status"]; since?: string } = {}): Promise<Decision[]> {
    const raw = await this.call("list_decisions", { ...filter });
    return unwrapList(raw, "decisions").map((d) => DecisionSchema.parse(d));
  }

  async getDecision(id: string): Promise<Decision> {
    const raw = (await this.call("get_decision", { id })) as Record<string, unknown> | null;
    const row = raw && typeof raw === "object" && "decision" in raw ? (raw as { decision: unknown }).decision : raw;
    return DecisionSchema.parse(row);
  }

  async completeDecision(input: { id: string; resultUrl?: string; error?: string; note?: string }): Promise<void> {
    await this.call("complete_decision", {
      id: input.id,
      ...(input.resultUrl ? { result_url: input.resultUrl } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.note ? { note: input.note } : {}),
    });
  }

  // ---- Metrics ---------------------------------------------------------------

  async getMetrics(filter: { source?: string; metric?: string; since?: string }): Promise<MetricPoint[]> {
    const raw = await this.call("get_metrics", { ...filter });
    return unwrapList(raw, "metrics")
      .map((p) => p as Record<string, unknown>)
      .filter((p) => typeof p["value"] === "number" || typeof p["value"] === "string")
      .map((p) => ({ value: Number(p["value"]), captured_at: String(p["captured_at"] ?? "") }))
      .sort((a, b) => a.captured_at.localeCompare(b.captured_at));
  }
}
