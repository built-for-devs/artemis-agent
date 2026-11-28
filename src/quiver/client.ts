// Quiver MCP client. Exposes typed calls for run state, decisions, dedupe, spend and
// metrics, and a guarded generic call for the model's tools. Context is read-only: the
// forbidden tools are filtered from every list and refused on every call.
import { z } from "zod";
import { AuthError, ForbiddenToolError, QuiverToolError, QuiverUnreachableError, statusOf } from "../errors.ts";
import { isForbidden } from "./tools.ts";
import { connectHttp, type McpConnection, type ToolInfo } from "./transport.ts";

export const DecisionSchema = z
  .object({
    id: z.string(),
    type: z.enum(["yes_no", "pick_one", "answer", "yes_with_changes"]),
    question: z.string().default(""),
    status: z.enum(["pending", "answered", "done", "failed"]),
    created_by: z.string().nullish(),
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

export type RunStarted =
  | { status: "started"; runId: string; expiredRunId?: string }
  | { status: "refused"; reason: string; expiredRunId?: string };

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

const AUTH_TEXT = /\b(401|403|unauthori[sz]ed|forbidden|invalid api key|invalid token)\b/i;
const NETWORK = /(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network|socket hang up)/i;

export class QuiverClient {
  private readonly conn: McpConnection;
  private toolCache: ToolInfo[] | undefined;
  /** Every tool name actually invoked, for tests and the run log. */
  readonly calls: string[] = [];

  constructor(conn: McpConnection) {
    this.conn = conn;
  }

  static async connect(url: string, key: string): Promise<QuiverClient> {
    try {
      return new QuiverClient(await connectHttp(url, key));
    } catch (err) {
      throw QuiverClient.mapError(err);
    }
  }

  static mapError(err: unknown): Error {
    if (err instanceof AuthError || err instanceof QuiverUnreachableError) return err;
    const status = statusOf(err);
    const message = err instanceof Error ? err.message : String(err);
    if (status === 401 || status === 403) return new AuthError("quiver", status, `auth quiver: ${message}`, { cause: err });
    if (/UnauthorizedError/.test(err instanceof Error ? err.name : "")) return new AuthError("quiver", 401, `auth quiver: ${message}`);
    if (NETWORK.test(message) || (status !== undefined && status >= 500)) {
      return new QuiverUnreachableError(`Quiver unreachable: ${message}`, { cause: err });
    }
    return err instanceof Error ? err : new Error(message);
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

  async call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (isForbidden(name)) throw new ForbiddenToolError(name);
    this.calls.push(name);
    let res;
    try {
      res = await this.conn.callTool(name, args);
    } catch (err) {
      throw QuiverClient.mapError(err);
    }
    if (res.isError) {
      if (AUTH_TEXT.test(res.text)) throw new AuthError("quiver", 403, `auth quiver: ${name}: ${res.text}`);
      throw new QuiverToolError(name, res.text || "tool error");
    }
    return res.structured ?? parseJson(res.text);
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

  async runStarted(job: string, timeoutSec: number, force: boolean): Promise<RunStarted> {
    let raw: unknown;
    try {
      raw = await this.call("run_started", { job, timeout_sec: timeoutSec, force });
    } catch (err) {
      if (err instanceof QuiverToolError && /refus|already|running|paused|locked/i.test(err.message)) {
        return { status: "refused", reason: err.message };
      }
      throw err;
    }
    const r = (raw ?? {}) as Record<string, unknown>;
    const expired = (r["expired_run_id"] ?? (r["expired"] as Record<string, unknown> | undefined)?.["run_id"]) as string | undefined;
    if (r["refused"] === true || r["status"] === "refused") {
      return { status: "refused", reason: String(r["reason"] ?? "refused"), ...(expired ? { expiredRunId: expired } : {}) };
    }
    const runId = (r["run_id"] ?? r["id"]) as string | undefined;
    if (!runId) throw new QuiverToolError("run_started", `no run_id in response: ${JSON.stringify(raw)}`);
    return { status: "started", runId, ...(expired ? { expiredRunId: expired } : {}) };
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

  async lastSeen(source: string): Promise<string[]> {
    const raw = await this.call("last_seen", { source });
    return unwrapList(raw, "keys").map(String);
  }

  async markSeen(source: string, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.call("mark_seen", { source, keys });
  }

  async spend(period: "day" | "month"): Promise<number> {
    const raw = (await this.call("spend", { period })) as Record<string, unknown> | number | null;
    if (typeof raw === "number") return raw;
    return Number(raw?.["cost_usd"] ?? raw?.["total_usd"] ?? raw?.["spend"] ?? 0);
  }

  // ---- Decisions -------------------------------------------------------------

  async createDecision(d: NewDecision): Promise<string> {
    const raw = (await this.call("create_decision", { ...d })) as Record<string, unknown> | null;
    const id = (raw?.["id"] ?? (raw?.["decision"] as Record<string, unknown> | undefined)?.["id"]) as string | undefined;
    if (!id) throw new QuiverToolError("create_decision", `no id in response: ${JSON.stringify(raw)}`);
    return id;
  }

  async listDecisions(filter: { status?: Decision["status"]; since?: string } = {}): Promise<Decision[]> {
    const raw = await this.call("list_decisions", { ...filter });
    return unwrapList(raw, "decisions").map((d) => DecisionSchema.parse(d));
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
