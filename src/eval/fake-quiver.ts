// An in-process fake Quiver MCP server over the SDK's in-memory transport. `artemis eval`
// serves fixtures/workspace/ through it, and the tests drive run state, decisions and
// failures through it. It implements the run_started lock and refusal rules as the spec
// writes them, and lists the context-write tools like the real server so tests can prove
// the client never exposes them.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { QuiverClient } from "../quiver/client.ts";
import { connectTransport } from "../quiver/transport.ts";

export interface Workspace {
  context: Record<string, unknown>;
  research: Record<string, unknown>[];
  rubrics: Record<string, unknown>[];
  competitors: Record<string, unknown>[];
  artifacts: Record<string, unknown>[];
}

export interface FakeRun {
  id: string;
  job: string;
  status: "running" | "done" | "failed";
  started_at: string;
  finished_at?: string;
  lock_until: string;
  error?: string;
  failed_step?: string;
  summary?: unknown;
  cost?: number;
}

export interface FakeDecision extends Record<string, unknown> {
  id: string;
  type: string;
  status: "pending" | "answered" | "done" | "failed";
  idempotency_key?: string;
}

type Handler = (args: Record<string, any>) => unknown;

interface ToolSpec {
  description: string;
  handler: Handler;
}

export function loadFixtureWorkspace(dir: string): Workspace {
  const read = <T>(file: string, fallback: T): T => (existsSync(join(dir, file)) ? (JSON.parse(readFileSync(join(dir, file), "utf8")) as T) : fallback);
  return {
    context: read("context.json", {}),
    research: read("research.json", []),
    rubrics: read("rubrics.json", []),
    competitors: read("competitors.json", []),
    artifacts: read("artifacts.json", []),
  };
}

export interface FakeQuiverOptions {
  now?: () => Date;
  /** Jobs whose schedule is daily or weekly (a second run the same day is refused without force). */
  dailyJobs?: string[];
  /** The client's wait between 429 retries. */
  sleep?: (ms: number) => Promise<void>;
}

export class FakeQuiver {
  readonly ws: Workspace;
  readonly runs: FakeRun[] = [];
  readonly decisions: FakeDecision[] = [];
  readonly paused = new Map<string, string>();
  readonly seen = new Map<string, string[]>();
  readonly metrics: Record<string, unknown>[] = [];
  readonly writes: { tool: string; args: Record<string, unknown> }[] = [];
  /** Tool name → failure to return: "auth" (403 text), "down" (thrown network error) or any message. */
  readonly failures = new Map<string, string>();
  /** Tool name → a failure returned for the next `times` calls only. */
  readonly transient = new Map<string, { message: string; times: number }>();
  daySpend = 0;
  private seq = 0;
  private readonly now: () => Date;
  private readonly dailyJobs: Set<string>;
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;
  readonly tools: Record<string, ToolSpec>;

  constructor(ws: Workspace, opts: FakeQuiverOptions = {}) {
    this.ws = structuredClone(ws);
    this.now = opts.now ?? (() => new Date());
    this.dailyJobs = new Set(opts.dailyJobs ?? []);
    this.sleep = opts.sleep;
    this.tools = this.buildTools();
  }

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  private record(tool: string): Handler {
    return (args) => {
      this.writes.push({ tool, args });
      const id = this.id(tool.split("_").pop() ?? "row");
      if (tool === "save_artifact") this.ws.artifacts.push({ id, ...args, created_at: this.now().toISOString() });
      return { id, ok: true };
    };
  }

  private buildTools(): Record<string, ToolSpec> {
    const t: Record<string, ToolSpec> = {
      get_context: { description: "Read the workspace context.", handler: () => ({ context: this.ws.context }) },
      list_research_entries: { description: "List research entries.", handler: () => ({ entries: this.ws.research }) },
      get_research_entry: { description: "Get one research entry.", handler: (a) => this.ws.research.find((r) => r["id"] === a["id"]) ?? null },
      list_competitors: { description: "List competitors.", handler: () => ({ competitors: this.ws.competitors }) },
      get_competitor: { description: "Get one competitor.", handler: (a) => this.ws.competitors.find((c) => c["id"] === a["id"]) ?? null },
      list_artifacts: { description: "List artifacts.", handler: () => ({ artifacts: this.ws.artifacts }) },
      get_artifact: { description: "Get one artifact.", handler: (a) => this.ws.artifacts.find((x) => x["id"] === a["id"]) ?? null },
      list_quotes: { description: "List quotes.", handler: () => ({ quotes: this.ws.research.flatMap((r) => (r["quotes"] as unknown[]) ?? []) }) },
      list_content: { description: "List content.", handler: () => ({ items: [] }) },
      get_content_calendar: { description: "Content calendar.", handler: () => ({ items: [] }) },
      list_tasks: { description: "List tasks.", handler: () => ({ tasks: [] }) },
      get_this_week: { description: "This week.", handler: () => ({ tasks: [], content: [] }) },
      list_campaigns: { description: "List campaigns.", handler: () => ({ campaigns: [] }) },
      get_performance_log: { description: "Performance log.", handler: () => ({ entries: [] }) },
      list_proposals: { description: "List context proposals.", handler: () => ({ proposals: [] }) },
      get_rubric: {
        description: "Get the workspace rubric for an output type.",
        handler: (a) => {
          const match =
            this.ws.rubrics.find((r) => r["output_type"] === a["output_type"] && r["audience"] === a["audience"]) ??
            this.ws.rubrics.find((r) => r["output_type"] === a["output_type"]);
          if (!match) throw new Error(`no rubric for ${String(a["output_type"])}`);
          return { rubric: match };
        },
      },
      save_artifact: { description: "Save an artifact.", handler: this.record("save_artifact") },
      update_artifact: { description: "Update an artifact.", handler: this.record("update_artifact") },
      save_research_entry: { description: "Save a research entry.", handler: this.record("save_research_entry") },
      create_task: { description: "Create a task.", handler: this.record("create_task") },
      save_content: { description: "Save content.", handler: this.record("save_content") },
      log_performance: { description: "Log performance.", handler: this.record("log_performance") },
      remember: { description: "Remember a working preference.", handler: this.record("remember") },
      recall: { description: "Recall memories.", handler: () => ({ memories: [] }) },
      record_metrics: {
        description: "Record metric snapshots.",
        handler: (a) => {
          for (const row of (a["rows"] as Record<string, unknown>[]) ?? []) this.metrics.push(row);
          return { ok: true };
        },
      },
      get_metrics: {
        description: "Read metric snapshots.",
        handler: (a) => ({ metrics: this.metrics.filter((m) => (!a["metric"] || m["metric"] === a["metric"]) && (!a["source"] || m["source"] === a["source"])) }),
      },
      record_visibility_run: { description: "Record an AI visibility run.", handler: this.record("record_visibility_run") },
      get_visibility_history: { description: "AI visibility history.", handler: () => ({ runs: [] }) },
      record_aeo_audit: { description: "Record an AEO audit.", handler: this.record("record_aeo_audit") },
      get_aeo_history: { description: "AEO audit history.", handler: () => ({ audits: [] }) },
      get_integrations: { description: "Integrations config.", handler: () => ({ integrations: {} }) },
      // Context writes exist on the server; the agent key may never call them.
      propose_context_update: { description: "Propose a context change.", handler: this.record("propose_context_update") },
      apply_context_update: { description: "Apply a context change.", handler: this.record("apply_context_update") },
      action_proposal: { description: "Approve or reject a proposal.", handler: this.record("action_proposal") },
      restore_context_version: { description: "Restore an earlier context version.", handler: this.record("restore_context_version") },
      answer_decision: { description: "Answer a decision (members only).", handler: this.record("answer_decision") },
      // Decisions
      create_decision: {
        description: "Create a decision.",
        handler: (a) => {
          const existing = a["idempotency_key"] ? this.decisions.find((d) => d.idempotency_key === a["idempotency_key"]) : undefined;
          if (existing) return { id: existing.id, duplicate: true };
          const d: FakeDecision = { ...a, id: this.id("dec"), type: String(a["type"]), status: "pending", created_at: this.now().toISOString() };
          this.decisions.push(d);
          return { id: d.id };
        },
      },
      list_decisions: {
        description: "List decisions.",
        handler: (a) => ({
          decisions: this.decisions.filter(
            (d) =>
              (!a["status"] || d.status === a["status"]) &&
              (!a["since"] || String(d["completed_at"] ?? d["created_at"] ?? "") >= String(a["since"])),
          ),
        }),
      },
      get_decision: {
        description: "Get one decision.",
        handler: (a) => {
          const d = this.decisions.find((x) => x.id === a["id"]);
          if (!d) throw new Error(`Decision '${String(a["id"])}' not found.`);
          return d;
        },
      },
      complete_decision: {
        description: "Complete a decision.",
        handler: (a) => {
          const d = this.decisions.find((x) => x.id === a["id"]);
          if (!d) throw new Error(`Decision '${String(a["id"])}' not found.`);
          // Quiver Hosted completes only an answered decision, once.
          if (d.status !== "answered") throw new Error(d.status === "pending" ? "This decision has not been answered yet; only an answered decision can be completed." : `This decision is already ${d.status}.`);
          d.status = a["error"] ? "failed" : "done";
          Object.assign(d, { result_url: a["result_url"] ?? null, error: a["error"] ?? null, note: a["note"] ?? null, completed_at: this.now().toISOString() });
          return { ok: true };
        },
      },
      // Run state
      run_started: { description: "Start a run.", handler: (a) => this.runStarted(String(a["job"]), Number(a["timeout_sec"] ?? 600), Boolean(a["force"]), typeof a["schedule"] === "string" ? a["schedule"] : undefined) },
      run_finished: {
        description: "Finish a run.",
        handler: (a) => {
          const r = this.runs.find((x) => x.id === a["run_id"]);
          if (!r) throw new Error(`no run ${String(a["run_id"])}`);
          Object.assign(r, { status: a["status"], summary: a["summary"], cost: a["cost"], error: a["error"], failed_step: a["failed_step"], finished_at: this.now().toISOString() });
          this.daySpend += Number(a["cost"] ?? 0);
          return { ok: true };
        },
      },
      pause_job: { description: "Pause a job.", handler: (a) => (this.paused.set(String(a["job"]), String(a["reason"] ?? "")), { ok: true }) },
      resume_job: { description: "Resume a job.", handler: (a) => (this.paused.delete(String(a["job"])), { ok: true }) },
      list_jobs: {
        description: "List jobs and pause state.",
        handler: () => ({
          jobs: [...new Set([...this.runs.map((r) => r.job), ...this.paused.keys()])].map((job) => ({ job, paused: this.paused.has(job), paused_reason: this.paused.get(job) ?? null })),
        }),
      },
      list_runs: {
        description: "List runs.",
        handler: (a) => ({ runs: this.runs.filter((r) => (!a["job"] || r.job === a["job"]) && (!a["status"] || r.status === a["status"])).slice(-(Number(a["limit"]) || 50)) }),
      },
      // Quiver Hosted: { source, last_key, last_seen_at, seen } where seen lists the given keys already recorded.
      last_seen: {
        description: "Seen keys for a source.",
        handler: (a) => {
          const source = String(a["source"]);
          if (!/^[a-z0-9][a-z0-9_.:/-]{0,127}$/.test(source)) throw new Error("source: A source is a lowercase slug");
          const all = this.seen.get(source) ?? [];
          const asked = Array.isArray(a["keys"]) ? (a["keys"] as string[]) : [];
          return { source, last_key: all.at(-1) ?? null, last_seen_at: all.length > 0 ? this.now().toISOString() : null, seen: asked.filter((k) => all.includes(k)) };
        },
      },
      mark_seen: {
        description: "Mark keys seen.",
        handler: (a) => {
          const source = String(a["source"]);
          if (!/^[a-z0-9][a-z0-9_.:/-]{0,127}$/.test(source)) throw new Error("source: A source is a lowercase slug");
          this.seen.set(source, [...(this.seen.get(source) ?? []), ...((a["keys"] as string[]) ?? [])]);
          return { ok: true };
        },
      },
      // Quiver Hosted: period is today | 7d | 30d | month; returns total_usd.
      spend: {
        description: "Spend for a period.",
        handler: (a) => {
          if (!["today", "7d", "30d", "month"].includes(String(a["period"]))) throw new Error(`period: Invalid option: expected one of "today"|"7d"|"30d"|"month"`);
          return { period: a["period"], total_usd: this.daySpend, by_job: {} };
        },
      },
    };
    return t;
  }

  // Mirrors Quiver Hosted's run_started: { run_id, expired_run_ids } or
  // { refused: true, reason: "paused" | "locked" | "already_ran_today", expired_run_ids }.
  runStarted(job: string, timeoutSec: number, force: boolean, schedule?: string): Record<string, unknown> {
    const now = this.now();
    if (this.paused.has(job)) return { refused: true, reason: "paused", paused_reason: this.paused.get(job), expired_run_ids: [] };
    let expired: string | undefined;
    const running = this.runs.find((r) => r.job === job && r.status === "running");
    if (running) {
      if (Date.parse(running.lock_until) > now.getTime()) return { refused: true, reason: "locked", running_run_id: running.id, lock_until: running.lock_until, expired_run_ids: [] };
      running.status = "failed";
      running.error = "lock expired";
      running.finished_at = now.toISOString();
      expired = running.id;
    }
    const today = now.toISOString().slice(0, 10);
    const cadenced = schedule === "daily" || schedule === "weekly" || this.dailyJobs.has(job);
    const expiredIds = expired ? [expired] : [];
    if (!force && cadenced && this.runs.some((r) => r.job === job && r.status === "done" && (r.finished_at ?? "").startsWith(today))) {
      return { refused: true, reason: "already_ran_today", expired_run_ids: expiredIds };
    }
    const run: FakeRun = {
      id: this.id("run"),
      job,
      status: "running",
      started_at: now.toISOString(),
      lock_until: new Date(now.getTime() + (timeoutSec + 300) * 1000).toISOString(),
    };
    this.runs.push(run);
    return { run_id: run.id, expired_run_ids: expiredIds };
  }

  /** Answers a decision the way a person does in Quiver's UI (test helper). */
  answer(id: string, answer: Record<string, unknown>, answeredAt?: string): void {
    const d = this.decisions.find((x) => x.id === id);
    if (!d) throw new Error(`no decision ${id}`);
    Object.assign(d, { status: "answered", answer, answered_at: answeredAt ?? this.now().toISOString() });
  }

  async connect(): Promise<QuiverClient> {
    const server = new Server({ name: "fake-quiver", version: "0.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: Object.entries(this.tools).map(([name, spec]) => ({ name, description: spec.description, inputSchema: { type: "object" as const, properties: {} } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      const once = this.transient.get(name);
      if (once && once.times > 0) {
        once.times -= 1;
        return { isError: true, content: [{ type: "text" as const, text: once.message }] };
      }
      const failure = this.failures.get(name);
      if (failure === "down") throw new Error("fetch failed: ECONNREFUSED");
      if (failure) return { isError: true, content: [{ type: "text" as const, text: failure === "auth" ? "403 Forbidden: agent key revoked" : failure }] };
      const spec = this.tools[name];
      if (!spec) return { isError: true, content: [{ type: "text" as const, text: `unknown tool ${name}` }] };
      try {
        const out = await spec.handler((req.params.arguments ?? {}) as Record<string, any>);
        return { content: [{ type: "text" as const, text: JSON.stringify(out ?? null) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
      }
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    return new QuiverClient(await connectTransport(clientSide), this.sleep ? { sleep: this.sleep } : {});
  }
}
