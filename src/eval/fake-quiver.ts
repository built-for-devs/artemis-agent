// An in-process fake Quiver MCP server over the SDK's in-memory transport. `artemis eval`
// and the dev Claude Code harness serve fixtures/workspace/ through it, and the tests drive
// run state, decisions and failures through it. Tool arguments and results follow Quiver
// Hosted's mcp/tools/*.ts; the run_started lock and refusal rules are implemented as the spec
// writes them, and the context-write tools are listed like the real server so tests can prove
// the client never exposes them. With a catalog directory it serves list_skills, get_skill and
// the skill resources a split payload names (fake-quiver-skills.ts).
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { QuiverClient } from "../quiver/client.ts";
import { connectTransport } from "../quiver/transport.ts";
import { Catalog, type WorkspaceView } from "../skills/catalog.ts";
import { libraryTools } from "./fake-quiver-library.ts";
import { skillTools } from "./fake-quiver-skills.ts";
import { appUrl, DEFAULT_APP_ORIGIN, withAppLinks } from "./fake-quiver-links.ts";
import { fail, type Handler, type Row, type StoreCtx, type ToolSpec } from "./fake-quiver-types.ts";
import { workTools } from "./fake-quiver-work.ts";
import { personOf, type Workspace } from "./fake-quiver-workspace.ts";

export { loadFixtureWorkspace, loadShippedRubrics, loadWorkspaceFile, mergeOverlay, withShippedRubrics, type Workspace } from "./fake-quiver-workspace.ts";
export type { ToolSpec } from "./fake-quiver-types.ts";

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
  decisions_created?: number;
  log_url?: string;
  /** Who runs it, as run_started records it: "runner", "claude-app" (the default) or "scheduled". */
  host?: string;
  usage?: unknown;
}

export interface FakeDecision extends Record<string, unknown> {
  id: string;
  type: string;
  status: "pending" | "answered" | "done" | "failed";
  idempotency_key?: string;
}

export interface FakeQuiverOptions {
  now?: () => Date;
  /** Jobs whose schedule is daily or weekly (a second run the same day is refused without force). */
  dailyJobs?: string[];
  /** The client's wait between 429 retries. */
  sleep?: (ms: number) => Promise<void>;
  /** An Artemis catalog checkout served by list_skills and get_skill. */
  catalogDir?: string;
}

export interface ToolResult {
  isError: boolean;
  text: string;
}

const DECISION_TYPES = ["yes_no", "pick_one", "answer", "yes_with_changes"] as const;
const JOB = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'A job is a lowercase slug, e.g. "weekly-report"');
const SOURCE = /^[a-z0-9][a-z0-9_.:/-]{0,127}$/;

/** Quiver Hosted's decision as tools return it (mcp/tools/decisions.ts summarize), with its app links. */
export function summarizeDecision(d: Row, origin: string = DEFAULT_APP_ORIGIN): Row {
  const pick = (k: string) => d[k] ?? null;
  return {
    id: d["id"], url: appUrl(origin, "decision", d["id"]), type: d["type"], status: d["status"], question: d["question"] ?? "", summary: pick("summary"), skill: d["skill"] ?? d["created_by"] ?? null,
    created_by: pick("created_by"), artifact_id: pick("artifact_id"), artifact_url: appUrl(origin, "artifact", d["artifact_id"]), content_id: pick("content_id"), content_url: appUrl(origin, "content", d["content_id"]), evidence_url: pick("evidence_url"), recommend: pick("recommend"),
    reason: pick("reason"), score: pick("score"), options: Array.isArray(d["options"]) ? d["options"] : [], action: pick("action"), answer: pick("answer"),
    answered_by: pick("answered_by"), answered_at: pick("answered_at"), result_url: pick("result_url"), error: pick("error"), completed_at: pick("completed_at"),
    completion_note: d["completion_note"] ?? d["note"] ?? null, created_at: pick("created_at"),
    ...(Array.isArray(d["comments"]) ? { comments: d["comments"] } : {}),
  };
}

/**
 * As Quiver Hosted's callerKeyError: `auto:` and `#` are reserved for keys Quiver derives,
 * `score:` (any case) for its score decisions; keys are at most 200 characters.
 */
export function callerKeyError(key: unknown): string | null {
  if (key === undefined) return null;
  if (typeof key !== "string" || key.trim() === "") return "idempotency_key must be a non-empty string";
  if (key.length > 200) return `idempotency_key is ${key.length} characters; at most 200`;
  if (key.startsWith("auto:") || key.includes("#")) return `idempotency_key '${key}' is reserved: a key you pass may not start with "auto:" or contain "#", which Quiver uses for the keys it derives. Use another key, or leave it out.`;
  if (key.toLowerCase().startsWith("score:")) return `idempotency_key '${key}' is reserved: keys starting "score:" are built by Quiver for the score decisions it raises itself. Use another key, or leave it out.`;
  return null;
}

function summarizeRun(r: FakeRun): Row {
  return {
    id: r.id, job: r.job, host: r.host ?? "runner", status: r.status, started_at: r.started_at, finished_at: r.finished_at ?? null, lock_until: r.lock_until, failed_step: r.failed_step ?? null,
    error: r.error ?? null, cost_usd: r.cost ?? 0, decisions_created: r.decisions_created ?? 0, summary: r.summary ?? null, log_url: r.log_url ?? null,
    ...(r.usage !== undefined ? { usage: r.usage } : {}),
  };
}

function checkAnswer(d: FakeDecision, raw: Row): Row {
  const choice = String(raw["choice"] ?? "");
  const note = typeof raw["note"] === "string" ? raw["note"].trim() : "";
  const text = typeof raw["text"] === "string" ? raw["text"].trim() : "";
  if (!["yes", "no", "yes_with_changes", "pick", "text"].includes(choice)) fail("answer is { choice, text?, note? } with choice one of yes, no, yes_with_changes, pick, text.");
  if (choice === "yes_with_changes") return note ? { choice, note } : fail("yes_with_changes needs a note saying what to change.");
  if (d.type === "yes_no" || d.type === "yes_with_changes") return choice === "yes" || choice === "no" ? { choice, ...(note ? { note } : {}) } : fail("Answer yes or no (or yes_with_changes with a note).");
  if (d.type === "pick_one") {
    const keys = (Array.isArray(d["options"]) ? (d["options"] as Row[]) : []).map((o) => String(o["key"]));
    if (choice !== "pick") fail('Answer a pick_one decision with choice "pick" and the option key as text.');
    return keys.includes(text) ? { choice, text, ...(note ? { note } : {}) } : fail(`Pick one of: ${keys.join(", ")}.`);
  }
  return choice === "text" && text ? { choice, text, ...(note ? { note } : {}) } : fail('Answer an answer decision with choice "text" and the reply as text.');
}

export class FakeQuiver {
  ws: Workspace;
  readonly runs: FakeRun[];
  readonly decisions: FakeDecision[];
  readonly paused = new Map<string, string>();
  readonly seen = new Map<string, string[]>();
  readonly metrics: Row[];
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
  readonly catalog: Catalog | null;
  readonly tools: Record<string, ToolSpec>;

  constructor(ws: Workspace, opts: FakeQuiverOptions = {}) {
    this.ws = structuredClone({ ...emptyLists(), ...ws });
    this.runs = this.ws.runs as unknown as FakeRun[];
    this.decisions = this.ws.decisions as unknown as FakeDecision[];
    this.metrics = this.ws.metrics;
    for (const j of this.ws.jobs) if (j["paused"]) this.paused.set(String(j["job"]), String(j["paused_reason"] ?? ""));
    for (const [tool, message] of Object.entries(this.ws.settings.toolFailures ?? {})) this.failures.set(tool, message);
    this.now = opts.now ?? (() => new Date());
    this.dailyJobs = new Set(opts.dailyJobs ?? []);
    this.sleep = opts.sleep;
    this.catalog = opts.catalogDir ? new Catalog(opts.catalogDir) : null;
    this.tools = this.buildTools();
    for (const name of this.ws.settings.removeTools ?? []) delete this.tools[name];
  }

  /** The workspace's app origin for result links: settings.appOrigin, else Relaywire's. */
  get appOrigin(): string {
    return this.ws.settings.appOrigin ?? DEFAULT_APP_ORIGIN;
  }

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  private ctx(): StoreCtx {
    const self = this;
    return {
      get ws() {
        return self.ws;
      },
      now: () => this.now(),
      id: (p) => this.id(p),
      write: (tool, args) => this.writes.push({ tool, args }),
    };
  }

  private decision(id: unknown): FakeDecision {
    return this.decisions.find((x) => x.id === id) ?? fail(`Decision '${String(id)}' not found.`);
  }

  private decisionTools(): Record<string, ToolSpec> {
    const write = (tool: string, h: Handler): Handler => (a) => {
      this.writes.push({ tool, args: a });
      return h(a);
    };
    return {
      create_decision: {
        description: "Ask a person for a decision. Public actions (publish, send, post, file) always become a decision. The person answers on the Decisions page, in a plugin session, or by commenting; answered decisions are carried out and closed with complete_decision. Pass an idempotency_key so a retried run does not ask twice.",
        input: z.object({
          type: z.enum(DECISION_TYPES).optional(), question: z.string(), summary: z.string().optional(), skill: z.string().optional(), artifact_id: z.string().optional(), content_id: z.string().optional(),
          evidence_url: z.string().optional(), recommend: z.string().optional(), reason: z.string().optional(), score: z.number().optional(),
          options: z.array(z.object({ key: z.string(), label: z.string(), detail: z.string().optional() })).optional(),
          action: z.object({ skill: z.string(), params: z.record(z.string(), z.unknown()).optional() }).optional(), idempotency_key: z.string().optional(),
        }).loose(),
        handler: write("create_decision", (a) => {
          const keyError = callerKeyError(a["idempotency_key"]);
          if (keyError) fail(keyError);
          const existing = a["idempotency_key"] ? this.decisions.find((d) => d.idempotency_key === a["idempotency_key"]) : undefined;
          if (existing) return { ...summarizeDecision(existing, this.appOrigin), created: false, duplicate: true };
          const type = String(a["type"] ?? "yes_no");
          if (type === "pick_one" && (!Array.isArray(a["options"]) || a["options"].length < 2)) fail("A pick_one decision needs at least two options.");
          const d: FakeDecision = { ...a, id: this.id("dec"), type, status: "pending", created_by: a["created_by"] ?? a["skill"] ?? null, created_at: this.now().toISOString() };
          this.decisions.push(d);
          return { ...summarizeDecision(d, this.appOrigin), created: true };
        }),
      },
      list_decisions: {
        description: "List decisions, newest first. status: pending (waiting for a person), answered (waiting to be carried out), done, failed. since: only decisions created at or after this ISO date-time.",
        input: z.object({ status: z.enum(["pending", "answered", "done", "failed"]).optional(), since: z.string().optional(), limit: z.number().int().min(1).max(200).optional() }),
        handler: (a) =>
          this.decisions
            .filter((d) => (!a["status"] || d.status === a["status"]) && (!a["since"] || String(d["completed_at"] ?? d["created_at"] ?? "") >= String(a["since"])))
            .sort((x, y) => String(y["created_at"] ?? "").localeCompare(String(x["created_at"] ?? "")))
            .slice(0, Number(a["limit"] ?? 50))
            .map((d) => ({ ...d, ...summarizeDecision(d, this.appOrigin), comment_count: Array.isArray(d["comments"]) ? d["comments"].length : 0 })),
      },
      get_decision: {
        description: "Get one decision with its comment thread.",
        input: z.object({ id: z.string() }),
        handler: (a) => {
          const d = this.decision(a["id"]);
          return { ...d, ...summarizeDecision(d, this.appOrigin), comments: Array.isArray(d["comments"]) ? d["comments"] : [] };
        },
      },
      answer_decision: {
        description: 'Answer a pending decision for the person in this session. answer: { choice: "yes" | "no" } for yes_no; { choice: "pick", text: <option key> } for pick_one; { choice: "text", text: <reply> } for answer; { choice: "yes_with_changes", note: <what to change> } on any type. Members only — the agent key cannot answer.',
        input: z.object({ id: z.string(), answer: z.object({ choice: z.string(), text: z.string().optional(), note: z.string().optional() }) }),
        handler: write("answer_decision", (a) => {
          if (!personOf(this.ws.settings)) fail("The agent key cannot answer a decision. A workspace member answers it.");
          const d = this.decision(a["id"]);
          if (d.status !== "pending") fail(`This decision is already ${d.status}; it can only be answered while pending.`);
          Object.assign(d, { status: "answered", answer: checkAnswer(d, a["answer"] as Row), answered_by: personOf(this.ws.settings), answered_at: this.now().toISOString() });
          return summarizeDecision(d, this.appOrigin);
        }),
      },
      complete_decision: {
        description: 'Close an answered decision once it has been carried out: result_url for what it produced (a PR, a post, a sent email), or error when carrying it out failed. A "no" is completed with neither. note is shown on the decision (say why when it was carried out more than 24 hours after the answer).',
        input: z.object({ id: z.string(), result_url: z.string().optional(), error: z.string().optional(), note: z.string().optional() }),
        handler: write("complete_decision", (a) => {
          const d = this.decision(a["id"]);
          // Quiver Hosted completes only an answered decision, once.
          if (d.status !== "answered") fail(d.status === "pending" ? "This decision has not been answered yet; only an answered decision can be completed." : `This decision is already ${d.status}.`);
          d.status = a["error"] ? "failed" : "done";
          Object.assign(d, { result_url: a["result_url"] ?? null, error: a["error"] ?? null, note: a["note"] ?? null, completion_note: a["note"] ?? null, completed_at: this.now().toISOString() });
          return summarizeDecision(d, this.appOrigin);
        }),
      },
      comment_decision: {
        description: "Comment on a decision. A person's comment on a pending decision answers it yes_with_changes, with the comment as the note. An agent's comment is only a comment.",
        input: z.object({ id: z.string(), body: z.string() }),
        handler: write("comment_decision", (a) => {
          const d = this.decision(a["id"]);
          const person = personOf(this.ws.settings);
          const answered = Boolean(person) && d.status === "pending";
          d["comments"] = [...(Array.isArray(d["comments"]) ? d["comments"] : []), { id: this.id("cmt"), author_id: person ?? "agent", body: a["body"], answered, created_at: this.now().toISOString() }];
          if (answered) Object.assign(d, { status: "answered", answer: { choice: "yes_with_changes", note: a["body"] }, answered_by: person, answered_at: this.now().toISOString() });
          return { ...summarizeDecision(d, this.appOrigin), answered_by_comment: answered };
        }),
      },
      get_notification_settings: {
        description: "Read whether new pending decisions are posted to a webhook (Slack-compatible), and whether each one is posted or a daily digest. The webhook URL itself is never returned.",
        handler: () => ({ configured: false, mode: null, hint: null, ...(this.ws.settings.notifications ?? {}) }),
      },
      set_notification_settings: {
        description: 'Set the webhook new pending decisions are posted to (a Slack incoming webhook or any endpoint that takes Slack-compatible JSON; https only) and the mode: "every" posts each decision, "batched" posts one digest a day. remove: true turns notifications off. Workspace admins only.',
        input: z.object({ webhook_url: z.string().optional(), mode: z.enum(["every", "batched"]).optional(), remove: z.boolean().optional() }),
        handler: write("set_notification_settings", (a) => {
          if (a["remove"]) return (this.ws.settings.notifications = { configured: false, mode: null, hint: null });
          if (!/^https:\/\//.test(String(a["webhook_url"] ?? ""))) fail("The webhook URL must be https.");
          return (this.ws.settings.notifications = { configured: true, mode: a["mode"] ?? "every", hint: new URL(String(a["webhook_url"])).host });
        }),
      },
    };
  }

  private runTools(): Record<string, ToolSpec> {
    const source = (a: Row) => {
      const s = String(a["source"]);
      if (!SOURCE.test(s)) fail('source: A source is a lowercase slug, e.g. "github:acme/app"');
      return s;
    };
    return {
      run_started: {
        description: 'Start a run of a job and take its lock (timeout_sec plus five minutes). Returns { run_id } or { refused: true, reason }: "paused" when the job is paused, "locked" when another run of it is still running with an unexpired lock (force never overrides either), "already_ran_today" when a daily or weekly job already finished a run today (UTC; force overrides).',
        input: z.object({ job: JOB, host: z.enum(["claude-app", "scheduled", "runner"]).optional(), timeout_sec: z.number().int().min(1).max(86_400), schedule: z.enum(["daily", "weekly", "other"]).optional(), force: z.boolean().optional() }),
        handler: (a) => {
          const host = typeof a["host"] === "string" ? a["host"] : "claude-app";
          if (host !== "runner") {
            // As Quiver Hosted: only a runner run takes the lock; any other host is recorded, never refused.
            const now = this.now().toISOString();
            const run: FakeRun = { id: this.id("run"), job: String(a["job"]), host, status: "running", started_at: now, lock_until: now };
            this.runs.push(run);
            return { run_id: run.id, host, expired_run_ids: [], lock_expired_decision_ids: [] };
          }
          return this.runStarted(String(a["job"]), Number(a["timeout_sec"] ?? 600), Boolean(a["force"]), typeof a["schedule"] === "string" ? a["schedule"] : undefined);
        },
      },
      run_finished: {
        description: "Finish a running run: status done or failed, cost in USD, the finding as summary ({ headline, line, noted, produced, delivered, cost_usd, failed_step }), and on failure the failed_step and error.",
        input: z.object({ run_id: z.string().min(1), status: z.enum(["done", "failed"]), cost: z.number().min(0).optional(), summary: z.unknown().optional(), failed_step: z.string().max(200).optional(), error: z.string().max(5000).optional(), decisions_created: z.number().int().min(0).optional(), log_url: z.string().optional(), usage: z.array(z.record(z.string(), z.unknown())).max(20).optional() }),
        handler: (a) => {
          const r = this.runs.find((x) => x.id === a["run_id"]) ?? fail(`no run ${String(a["run_id"])}`);
          Object.assign(r, { status: a["status"], summary: a["summary"], cost: a["cost"], error: a["error"], failed_step: a["failed_step"], decisions_created: a["decisions_created"], log_url: a["log_url"], ...(a["usage"] !== undefined ? { usage: a["usage"] } : {}), finished_at: this.now().toISOString() });
          this.daySpend += Number(a["cost"] ?? 0);
          return summarizeRun(r);
        },
      },
      pause_job: {
        description: 'Pause a job (for example after an auth failure) so the scheduler skips it until resume_job. run_started refuses a paused job with reason "paused".',
        input: z.object({ job: JOB, reason: z.string().max(500).optional() }),
        handler: (a) => (this.paused.set(String(a["job"]), String(a["reason"] ?? "")), { job: a["job"], paused: true, paused_reason: a["reason"] ?? null }),
      },
      resume_job: {
        description: "Resume a paused job.",
        input: z.object({ job: JOB }),
        handler: (a) => (this.paused.delete(String(a["job"])), { job: a["job"], paused: false }),
      },
      list_jobs: {
        description: "Every agent job Quiver has seen, with whether it is paused and why, and its last run with that run's finding.",
        handler: () =>
          [...new Set([...this.runs.map((r) => r.job), ...this.paused.keys()])].map((job) => {
            const last = this.runs.filter((r) => r.job === job).sort((x, y) => y.started_at.localeCompare(x.started_at))[0];
            return { job, paused: this.paused.has(job), paused_reason: this.paused.get(job) ?? null, last_run: last ? summarizeRun(last) : null };
          }),
      },
      list_runs: {
        description: "Recent agent runs, newest first, each with its finding (summary), status, cost and failed step.",
        input: z.object({ job: JOB.optional(), status: z.enum(["running", "done", "failed"]).optional(), limit: z.number().int().min(1).max(200).optional() }),
        handler: (a) =>
          this.runs
            .filter((r) => (!a["job"] || r.job === a["job"]) && (!a["status"] || r.status === a["status"]))
            .slice(-(Number(a["limit"]) || 50))
            .map(summarizeRun),
      },
      last_seen: {
        description: "The most recent dedupe key recorded for a source (change SHAs, mention ids, research sources), and — when keys are given — which of them were already seen.",
        input: z.object({ source: z.string(), keys: z.array(z.string().min(1).max(500)).max(500).optional() }),
        handler: (a) => {
          const s = source(a);
          const all = this.seen.get(s) ?? [];
          const asked = Array.isArray(a["keys"]) ? (a["keys"] as string[]) : [];
          return { source: s, last_key: all.at(-1) ?? null, last_seen_at: all.length > 0 ? this.now().toISOString() : null, seen: asked.filter((k) => all.includes(k)) };
        },
      },
      mark_seen: {
        description: "Record dedupe keys for a source once the step that used them has succeeded. Keys already seen are skipped.",
        input: z.object({ source: z.string(), keys: z.array(z.string().min(1).max(500)).min(1).max(500) }),
        handler: (a) => {
          const s = source(a);
          const before = this.seen.get(s) ?? [];
          const fresh = [...new Set((a["keys"] as string[]) ?? [])].filter((k) => !before.includes(k));
          this.seen.set(s, [...before, ...fresh]);
          return { source: s, added: fresh.length, already_seen: new Set((a["keys"] as string[]) ?? []).size - fresh.length };
        },
      },
      spend: {
        description: "Agent spend in USD over a period (today, 7d, 30d, or this calendar month, UTC), in total and by job, from the runs recorded here.",
        input: z.object({ period: z.string() }),
        handler: (a) => {
          if (!["today", "7d", "30d", "month"].includes(String(a["period"]))) fail(`period: Invalid option: expected one of "today"|"7d"|"30d"|"month"`);
          return { period: a["period"], since: new Date(this.now().getTime() - 86_400_000).toISOString(), total_usd: this.daySpend, by_job: {} };
        },
      },
    };
  }

  private buildTools(): Record<string, ToolSpec> {
    const ctx = this.ctx();
    const skills = skillTools({
      catalog: this.catalog,
      workspace: () => this.workspaceView(),
      toolNames: () => Object.keys(this.tools),
      startRunnerRun: (job, timeoutSec, force, schedule) => this.runStarted(job, timeoutSec, force, schedule),
      recordRun: (job) => {
        const now = this.now().toISOString();
        const run: FakeRun = { id: this.id("run"), job, status: "running", started_at: now, lock_until: now };
        this.runs.push(run);
        return run.id;
      },
    });
    return { ...withAppLinks({ ...libraryTools(ctx), ...workTools(ctx) }, () => this.appOrigin), ...this.decisionTools(), ...this.runTools(), ...skills };
  }

  /** The workspace half of get_skill: the workspace's rubric (as get_rubric answers) and its integrations. */
  workspaceView(): WorkspaceView {
    return {
      rubric: async (outputType, audience) => {
        const res = await this.callTool("get_rubric", { output_type: outputType, ...(audience ? { audience } : {}) });
        return res.isError ? null : (JSON.parse(res.text) as unknown);
      },
      integrations: async () => this.ws.integrations,
    };
  }

  // Mirrors Quiver Hosted's run_started: { run_id, expired_run_ids } or
  // { refused: true, reason: "paused" | "locked" | "already_ran_today", expired_run_ids }.
  runStarted(job: string, timeoutSec: number, force: boolean, schedule?: string): Record<string, unknown> {
    const now = this.now();
    if (this.paused.has(job)) return { refused: true, reason: "paused", paused_reason: this.paused.get(job), expired_run_ids: [], lock_expired_decision_ids: [] };
    let expired: string | undefined;
    const running = this.runs.find((r) => r.job === job && r.status === "running");
    if (running) {
      if (Date.parse(running.lock_until) > now.getTime()) return { refused: true, reason: "locked", running_run_id: running.id, lock_until: running.lock_until, expired_run_ids: [], lock_expired_decision_ids: [] };
      running.status = "failed";
      running.error = "lock expired";
      running.finished_at = now.toISOString();
      expired = running.id;
    }
    const today = now.toISOString().slice(0, 10);
    const cadenced = schedule === "daily" || schedule === "weekly" || this.dailyJobs.has(job);
    const expiredIds = expired ? [expired] : [];
    if (!force && cadenced && this.runs.some((r) => r.job === job && r.status === "done" && (r.finished_at ?? "").startsWith(today))) {
      return { refused: true, reason: "already_ran_today", expired_run_ids: expiredIds, lock_expired_decision_ids: [] };
    }
    const run: FakeRun = { id: this.id("run"), job, host: "runner", status: "running", started_at: now.toISOString(), lock_until: new Date(now.getTime() + (timeoutSec + 300) * 1000).toISOString() };
    this.runs.push(run);
    return { run_id: run.id, expired_run_ids: expiredIds, lock_expired_decision_ids: [] };
  }

  /** Answers a decision the way a person does in Quiver's UI (test helper). */
  answer(id: string, answer: Record<string, unknown>, answeredAt?: string): void {
    const d = this.decisions.find((x) => x.id === id);
    if (!d) throw new Error(`no decision ${id}`);
    Object.assign(d, { status: "answered", answer, answered_at: answeredAt ?? this.now().toISOString() });
  }

  /** The tool list as the MCP server lists it, with each tool's argument schema. */
  listTools(): { name: string; description: string; inputSchema: { type: "object"; [k: string]: unknown } }[] {
    // Like Quiver, an agent key's tool list leaves out answer_decision.
    return Object.entries(this.tools).filter(([name]) => !(this.ws.settings.agentKey && name === "answer_decision")).map(([name, spec]) => ({
      name,
      description: spec.description,
      inputSchema: spec.input ? ({ ...(z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as Row), type: "object" as const }) : { type: "object" as const, properties: {} },
    }));
  }

  /** Serves a resource URI that get_skill listed. */
  async readResource(uri: string): Promise<string> {
    if (!this.catalog) throw new Error("No Artemis catalog is vendored on this server.");
    return this.catalog.readResource(uri, this.workspaceView());
  }

  /** Runs one tool call the way the server answers it. Throws only for a "down" failure (a network error). */
  async callTool(name: string, rawArgs: Record<string, unknown>): Promise<ToolResult> {
    const once = this.transient.get(name);
    if (once && once.times > 0) {
      once.times -= 1;
      return { isError: true, text: once.message };
    }
    const failure = this.failures.get(name);
    if (failure === "down") throw new Error("fetch failed: ECONNREFUSED");
    if (failure) return { isError: true, text: failure === "auth" ? "403 Forbidden: agent key revoked" : failure };
    const spec = this.tools[name];
    if (!spec) return { isError: true, text: `unknown tool ${name}` };
    let args = rawArgs;
    if (spec.input) {
      const parsed = spec.input.safeParse(rawArgs);
      if (!parsed.success) return { isError: true, text: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ") };
      args = { ...rawArgs, ...(parsed.data as Row) };
    }
    try {
      const out = await spec.handler(args);
      return { isError: false, text: typeof out === "string" ? out : JSON.stringify(out ?? null, null, 2) };
    } catch (err) {
      return { isError: true, text: err instanceof Error ? err.message : String(err) };
    }
  }

  async connect(): Promise<QuiverClient> {
    const server = new Server({ name: "fake-quiver", version: "0.0.0" }, { capabilities: { tools: {}, resources: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.listTools() }));
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({ contents: [{ uri: req.params.uri, mimeType: "text/markdown", text: await this.readResource(req.params.uri) }] }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const res = await this.callTool(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>);
      return { ...(res.isError ? { isError: true } : {}), content: [{ type: "text" as const, text: res.text }] };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    return new QuiverClient(await connectTransport(clientSide), this.sleep ? { sleep: this.sleep } : {});
  }
}

function emptyLists(): Partial<Workspace> {
  return { contextHistory: [], research: [], rubrics: [], competitors: [], artifacts: [], campaigns: [], content: [], tasks: [], memories: [], decisions: [], runs: [], jobs: [], metrics: [], visibilityRuns: [], aeoAudits: [], performanceLogs: [], sessions: [], integrations: {}, settings: {} };
}
