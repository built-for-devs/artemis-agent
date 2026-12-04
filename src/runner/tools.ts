// The tools the model may call during a run, built from the job's declared scopes.
// Quiver tools use the server's own schemas; forbidden and code-only tools never appear.
// Outbound connector actions are never model tools: they run only in carry-out.
import { z } from "zod";
import type { Gateway } from "../gateway/index.ts";
import { TREG_DEFAULT_MAX_COST_USD, TregClient } from "../adapters/treg/index.ts";
import type { ArtemisConfig } from "../config.ts";
import { GitHubConnector } from "../connectors/github.ts";
import { guardPatchFile, repoLabel, listReleases, listRepoTree, readPullRequest, readRepoFile, REPO_TOOLS_NOTE, type RepoReadDeps } from "../connectors/repo-read.ts";
import { createRepoRedactor } from "../connectors/repo-redact.ts";
import { RateLimitError } from "../errors.ts";
import { assertReadableRepo, assertRef } from "../connectors/repos.ts";
import type { FetchLike } from "../connectors/http.ts";
import { errorMessage } from "../errors.ts";
import type { ToolCall, ToolDef } from "../gateway/types.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { QUIVER_SCOPES, quiverToolsForScopes, READ_TOOLS } from "../quiver/tools.ts";
import type { Skill, SkillSource } from "../skills/loader.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { REPO_RUN_MAX_PAGE_FETCHES, REPO_RUN_MAX_USER_AGENT, repoRunUrlCheck } from "./page-policy.ts";
import { TREG_SCOPES } from "../scope-rules.ts";
import type { RunLedger } from "./produced.ts";
import { safeFetch, type SafeFetchDeps } from "./safe-fetch.ts";

export const FinishSchema = z.object({
  output: z.string().default(""),
  nothing_new: z.boolean().default(false),
  artifact_id: z.string().optional(),
  artifact_url: z.string().optional(),
  headline: z.string().default(""),
  line: z.string().default(""),
  noted: z
    .array(z.object({ metric: z.string(), value: z.number(), source: z.string().optional(), slug: z.string().optional() }))
    .default([]),
  produced: z
    .array(z.object({ kind: z.enum(["artifact", "decision", "content", "research", "task"]), id: z.string().optional(), url: z.string().optional() }))
    .default([]),
  decisions: z
    .array(
      z.object({
        type: z.enum(["yes_no", "pick_one", "answer", "yes_with_changes"]),
        question: z.string().min(1),
        summary: z.string().optional(),
        recommend: z.string().optional(),
        reason: z.string().optional(),
        options: z.array(z.string()).optional(),
        evidence_url: z.string().optional(),
        artifact_id: z.string().optional(),
        action: z.object({ skill: z.string(), params: z.record(z.string(), z.unknown()).default({}) }).optional(),
      }),
    )
    .default([]),
});
export type FinishPayload = z.infer<typeof FinishSchema>;

const FINISH_DEF: ToolDef = {
  name: "finish",
  description:
    "End the run. Pass the deliverable (markdown) as output, the Quiver artifact id you saved, the finding headline (a count or pass ratio) and line, noted metrics, and the decisions this run should raise. Code scores the output and creates the decisions; never call create_decision yourself. Set nothing_new for a recurring run with nothing above its threshold.",
  inputSchema: {
    type: "object",
    properties: {
      output: { type: "string" },
      nothing_new: { type: "boolean" },
      artifact_id: { type: "string" },
      artifact_url: { type: "string" },
      headline: { type: "string" },
      line: { type: "string" },
      noted: {
        type: "array",
        items: {
          type: "object",
          properties: { metric: { type: "string" }, value: { type: "number" }, source: { type: "string" }, slug: { type: "string" } },
          required: ["metric", "value"],
        },
      },
      produced: {
        type: "array",
        items: { type: "object", properties: { kind: { type: "string" }, id: { type: "string" }, url: { type: "string" } }, required: ["kind"] },
      },
      decisions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["yes_no", "pick_one", "answer", "yes_with_changes"] },
            question: { type: "string" },
            summary: { type: "string" },
            recommend: { type: "string" },
            reason: { type: "string" },
            options: { type: "array", items: { type: "string" } },
            evidence_url: { type: "string" },
            artifact_id: { type: "string" },
            action: { type: "object", properties: { skill: { type: "string" }, params: { type: "object" } }, required: ["skill"] },
          },
          required: ["type", "question"],
        },
      },
    },
    required: ["output", "headline", "line"],
  },
};

type Handler = (input: Record<string, unknown>) => Promise<unknown>;

export interface ToolResult {
  output: string;
  isError: boolean;
}

const MAX_RESULT_CHARS = 24_000;

export class ToolRegistry {
  readonly defs: ToolDef[] = [];
  private readonly handlers = new Map<string, Handler>();
  private readonly maxChars = new Map<string, number>();
  /** Extra system prompt lines for the tools registered (how adapter operations map onto them). */
  readonly notes: string[] = [];
  finished: FinishPayload | undefined;
  /** Milliseconds one tool call may take (the time left, capped by http.timeoutMs); set where the host stops the function. */
  callLimit: (() => number) | undefined;
  private readonly log: RunLog | undefined;
  private readonly ledger: RunLedger | undefined;

  constructor(log?: RunLog, ledger?: RunLedger) {
    this.log = log;
    this.ledger = ledger;
    this.add(FINISH_DEF, async (input) => {
      this.finished = FinishSchema.parse(input);
      return { ok: true };
    });
  }

  /** opts.maxChars raises the output cap for a tool whose handler already caps what it returns. */
  add(def: ToolDef, handler: Handler, opts: { maxChars?: number } = {}): void {
    if (this.handlers.has(def.name)) return;
    this.defs.push(def);
    this.handlers.set(def.name, handler);
    if (opts.maxChars) this.maxChars.set(def.name, opts.maxChars);
  }

  names(): string[] {
    return this.defs.map((d) => d.name);
  }

  /** Gives up on a tool call that cannot finish in the time left. The finish tool is local and quick, so it is never held back. */
  private async withinLimit<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const limit = this.callLimit;
    if (!limit || name === "finish") return fn();
    const ms = limit();
    if (ms <= 0) throw new Error(`The job ran out of time before ${name} could run.`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The job ran out of time before ${name} finished.`)), ms);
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

  async execute(call: ToolCall): Promise<ToolResult> {
    const handler = this.handlers.get(call.name);
    if (!handler) return { output: `unknown tool ${call.name}; available: ${this.names().join(", ")}`, isError: true };
    try {
      const result = await this.withinLimit(call.name, () => handler(call.input));
      // Recorded as soon as it is saved, so a later failure still reports it.
      this.ledger?.recordToolResult(call.name, result);
      const text = typeof result === "string" ? result : JSON.stringify(result);
      this.log?.event("tool.call", { tool: call.name, ok: true, ids: idsIn(result), chars: text.length });
      const max = this.maxChars.get(call.name) ?? MAX_RESULT_CHARS;
      return { output: text.length > max ? `${text.slice(0, max)}\n[truncated]` : text, isError: false };
    } catch (err) {
      if (["AuthError", "QuiverUnreachableError", "SpendCapError"].includes((err as Error).name)) throw err;
      this.log?.event("tool.call", { tool: call.name, ok: false, error: errorMessage(err) }, "warn");
      return { output: errorMessage(err), isError: true };
    }
  }
}

/** Quiver ids touched by a tool result, for logs: ids only, never payloads. */
export function idsIn(value: unknown, depth = 0): string[] {
  if (depth > 3 || value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.slice(0, 20).flatMap((v) => idsIn(v, depth + 1));
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if ((k === "id" || k.endsWith("_id")) && typeof v === "string") out.push(v);
    else if (typeof v === "object") out.push(...idsIn(v, depth + 1));
  }
  return [...new Set(out)].slice(0, 20);
}

export interface RegistryOptions {
  scopes: readonly string[];
  quiver: QuiverClient;
  skill: Skill;
  config: ArtemisConfig;
  /** Serves the skill's reference resources to read_skill_resource. */
  skills?: SkillSource;
  log?: RunLog;
  fetch?: FetchLike;
  /** Resolver and transport for fetch_page (tests). */
  page?: SafeFetchDeps;
  /** The run's spend caps; paid tool calls (treg_call) are checked and counted here. */
  spend?: Pick<Gateway, "checkCaps" | "recordCost" | "remainingUsd">;
  /** Records what the model's tool calls save. */
  produced?: RunLedger;
}

export { TREG_SCOPES } from "../scope-rules.ts";

/**
 * The Quiver tools the model may call: the job's scopes grant them, and the skill's
 * quiver_tools (from get_skill) must name them. A skill that names none calls no Quiver tools,
 * so it gets only the read tools its job's scopes grant, never a write tool.
 * update_artifact rides with save_artifact for the same-day rerun rule.
 */
export function allowedQuiverTools(scopes: readonly string[], skillTools: readonly string[]): { allowed: Set<string>; notGranted: string[]; readOnly: boolean } {
  const granted = quiverToolsForScopes(scopes);
  if (skillTools.length === 0) return { allowed: new Set(granted.filter((t) => READ_TOOLS.includes(t))), notGranted: [], readOnly: true };
  const wanted = new Set(skillTools);
  if (wanted.has("save_artifact")) wanted.add("update_artifact");
  const grantable = new Set(quiverToolsForScopes(Object.keys(QUIVER_SCOPES)));
  return {
    allowed: new Set(granted.filter((t) => wanted.has(t))),
    notGranted: [...wanted].filter((t) => grantable.has(t) && !granted.includes(t)).sort(),
    readOnly: false,
  };
}

/** A resource URI's path inside its skill (artemis://skills/<name>/references/x.md → references/x.md). */
function referencePath(uri: string, skill: string): string | null {
  const marker = `/${skill}/`;
  const at = uri.indexOf(marker);
  return at < 0 ? null : uri.slice(at + marker.length);
}

export async function buildRegistry(opts: RegistryOptions): Promise<ToolRegistry> {
  const reg = new ToolRegistry(opts.log, opts.produced);
  const { allowed, notGranted, readOnly } = allowedQuiverTools(opts.scopes, opts.skill.quiverTools);
  if (readOnly) opts.log?.event("tools.read_only", { skill: opts.skill.name, reason: "quiver_tools is empty", tools: [...allowed].sort() }, "warn");
  if (notGranted.length > 0) opts.log?.event("tools.not_granted", { skill: opts.skill.name, tools: notGranted }, "warn");
  for (const tool of await opts.quiver.listTools()) {
    if (!allowed.has(tool.name)) continue;
    reg.add({ name: tool.name, description: tool.description, inputSchema: stripSchema(tool.inputSchema) }, (input) =>
      opts.quiver.call(tool.name, input, { via: "model" }),
    );
  }

  const references = opts.skill.references;
  const source = opts.skills;
  if (references.length > 0 && source) {
    reg.add(
      {
        name: "read_skill_resource",
        description: `Read one of this skill's reference files by its URI or its path (e.g. references/method.md). Resources: ${references.map((r) => r.uri).join(", ")}.`,
        inputSchema: { type: "object", properties: { uri: { type: "string" } }, required: ["uri"] },
      },
      async (input) => {
        const asked = String(input["uri"] ?? input["path"] ?? "").trim();
        const hit = references.find((r) => r.uri === asked || referencePath(r.uri, opts.skill.name) === asked);
        if (!hit) throw new Error(`not a resource of ${opts.skill.name}: ${asked}; resources: ${references.map((r) => r.uri).join(", ")}`);
        return source.readResource(hit.uri);
      },
    );
  }

  const f = { ...(opts.fetch ? { fetch: opts.fetch } : {}), timeoutMs: opts.config.http.timeoutMs };
  if (opts.scopes.some((s) => TREG_SCOPES.includes(s)) && opts.config.treg.token) {
    const treg = new TregClient({ token: opts.config.treg.token, ...(opts.config.treg.org ? { org: opts.config.treg.org } : {}), ...f });
    reg.add(
      {
        name: "treg_call",
        description:
          "Call a paid data provider through Treg: path is <provider>/<path relative to the provider's base URL>, e.g. dataforseo/serp/google/organic/live/advanced. Method, query and body pass through unchanged.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            method: { type: "string", enum: ["GET", "POST"] },
            query: { type: "object" },
            body: {},
          },
          required: ["path"],
        },
      },
      async (input) => {
        // Repo text must not leave through a third party (scope-rules.ts); jobs that mix the two are refused at load.
        if (opts.scopes.includes("repo.read")) {
          throw new Error("treg_call is off in this run: the job can read your repos, and repo text must not be sent to outside services.");
        }
        // A paid call: refuse it at the cap, cap its price at the room left, and count what it cost.
        opts.spend?.checkCaps();
        const ceiling = Math.min(TREG_DEFAULT_MAX_COST_USD, opts.spend?.remainingUsd() ?? TREG_DEFAULT_MAX_COST_USD);
        const res = await treg.call(String(input["path"]), {
          ...(input["method"] ? { method: input["method"] as "GET" | "POST" } : {}),
          ...(input["query"] ? { query: input["query"] as Record<string, string> } : {}),
          ...(input["body"] !== undefined ? { body: input["body"] } : {}),
          maxCostUsd: ceiling,
        });
        opts.spend?.recordCost("treg_call", res.costUsd);
        return { status: res.status, body: res.body, cost_usd: res.costUsd };
      },
    );
  }

  if (opts.scopes.includes("repo.read") && opts.config.connectors.github) {
    const gh = new GitHubConnector({ token: opts.config.connectors.github, ...f });
    const config = opts.config;
    // Repo text goes to the model provider: credentials in it are stripped first.
    const redact = createRepoRedactor(config);
    const stop = repoReadStop();
    reg.add(
      {
        name: "github_commit",
        description: "Read one commit of a watched repo: message and changed files with patches (long patches are cut).",
        inputSchema: { type: "object", properties: { repo: { type: "string" }, sha: { type: "string" } }, required: ["repo", "sha"] },
      },
      stop(async (input) => {
        const repo = assertReadableRepo(config, String(input["repo"] ?? ""));
        const commit = await gh.getCommit(repo, assertRef(String(input["sha"] ?? "")));
        return { ...repoLabel(repo), ...commit, message: redact(commit.message).text, files: commit.files.map((f) => cutPatch(guardPatchFile(redact, f))) };
      }),
    );
    reg.add(
      {
        name: "github_compare",
        description: "Compare two refs of a watched repo: changed files with patches (long patches are cut).",
        inputSchema: {
          type: "object",
          properties: { repo: { type: "string" }, base: { type: "string" }, head: { type: "string" } },
          required: ["repo", "base", "head"],
        },
      },
      stop(async (input) => {
        const repo = assertReadableRepo(config, String(input["repo"] ?? ""));
        const cmp = await gh.compare(repo, assertRef(String(input["base"] ?? "")), assertRef(String(input["head"] ?? "")));
        return { ...repoLabel(repo), ...cmp, files: cmp.files.map((f) => cutPatch(guardPatchFile(redact, f))) };
      }),
    );
    addRepoReadTools(reg, { gh, redact }, config, stop);
  }

  if (opts.scopes.includes("browser.read")) {
    // A run that can read repos fetches only the client's own sites (see page-policy.ts).
    const repoRun = opts.scopes.includes("repo.read");
    const pageDeps: SafeFetchDeps = repoRun ? { ...(opts.page ?? {}), allowUrl: repoRunUrlCheck(opts.config.product.sites) } : (opts.page ?? {});
    let pageFetches = 0;
    reg.add(
      {
        name: "fetch_page",
        description: "GET a public URL the way an AI crawler does (no JavaScript). Returns status, headers and up to 60,000 characters of body.",
        inputSchema: { type: "object", properties: { url: { type: "string" }, user_agent: { type: "string" } }, required: ["url"] },
      },
      async (input) => {
        const agent = input["user_agent"] ? String(input["user_agent"]) : undefined;
        if (repoRun && agent && agent.length > REPO_RUN_MAX_USER_AGENT) throw new Error(`user_agent is longer than ${REPO_RUN_MAX_USER_AGENT} characters.`);
        if (repoRun) {
          if (pageFetches >= REPO_RUN_MAX_PAGE_FETCHES) {
            throw new Error(`This run already made ${REPO_RUN_MAX_PAGE_FETCHES} page fetches, the most a job that can read your repos may make.`);
          }
          pageFetches += 1;
        }
        return fetchPage(String(input["url"]), agent, pageDeps);
      },
    );
  }
  return reg;
}

const REPO_PROP = { type: "string", description: "owner/name, one of the repos in product.repos, watch.repos or watch.siteRepos" };
const REF_PROP = { type: "string", description: "branch, tag or commit SHA; the default branch when omitted" };
/** Output caps for the repo tools; each handler already keeps its result under these. */
const REPO_TOOL_MAX_CHARS = 64_000;

/** github_file, github_tree, github_pr and github_releases: read-only, product and watched repos only. */
/**
 * Wraps repo tool handlers so the first GitHub rate limit stops repo reading for the run:
 * later calls fail at once without calling GitHub, so the model can't keep retrying.
 */
function repoReadStop(): (h: Handler) => Handler {
  let stopped: string | undefined;
  return (h) => async (input) => {
    if (stopped) throw new Error(stopped);
    try {
      return await h(input);
    } catch (err) {
      if (err instanceof RateLimitError && err.service === "github") {
        stopped = `Repo reading is stopped for this run: ${err.message} Finish with what you have.`;
        throw new Error(stopped);
      }
      throw err;
    }
  };
}

function addRepoReadTools(reg: ToolRegistry, deps: RepoReadDeps, config: ArtemisConfig, stop: (h: Handler) => Handler): void {
  const repoOf = (input: Record<string, unknown>): string => assertReadableRepo(config, String(input["repo"] ?? ""));
  const opt = (v: unknown): string | undefined => (v === undefined || v === null || v === "" ? undefined : String(v));
  const cap = { maxChars: REPO_TOOL_MAX_CHARS };
  reg.add(
    {
      name: "github_file",
      description:
        "Read one text file from a product or watched repo (the repo adapter's read operation for a file). Returns up to 20,000 characters; when truncated, call again with next_offset. Refuses binaries, files over 1 MB, anything under .github/ and secrets files (.env*, *.pem, *.key, id_rsa*).",
      inputSchema: {
        type: "object",
        properties: { repo: REPO_PROP, path: { type: "string" }, ref: REF_PROP, offset: { type: "integer", description: "character offset to continue a truncated file" } },
        required: ["repo", "path"],
      },
    },
    stop(async (input) => readRepoFile(deps, repoOf(input), String(input["path"] ?? ""), opt(input["ref"]), input["offset"] === undefined ? 0 : Number(input["offset"]))),
    cap,
  );
  reg.add(
    {
      name: "github_tree",
      description: "List files and folders in a product or watched repo, under path or the whole repo (the repo adapter's read operation for a directory). Returns path, type and size, up to 500 entries.",
      inputSchema: { type: "object", properties: { repo: REPO_PROP, path: { type: "string" }, ref: REF_PROP }, required: ["repo"] },
    },
    stop(async (input) => listRepoTree(deps, repoOf(input), opt(input["path"]), opt(input["ref"]))),
    cap,
  );
  reg.add(
    {
      name: "github_pr",
      description: "Read one pull request of a product or watched repo (the repo adapter's pr operation): title, body, labels, state, merged, base and head, and changed file names without patches.",
      inputSchema: { type: "object", properties: { repo: REPO_PROP, number: { type: "integer" } }, required: ["repo", "number"] },
    },
    stop(async (input) => readPullRequest(deps, repoOf(input), Number(input["number"]))),
    cap,
  );
  reg.add(
    {
      name: "github_releases",
      description: "List recent published releases of a product or watched repo, newest first: tag, name, date and release notes (cut at 2,000 characters each).",
      inputSchema: { type: "object", properties: { repo: REPO_PROP, limit: { type: "integer", description: "1 to 20, default 5" } }, required: ["repo"] },
    },
    stop(async (input) => listReleases(deps, repoOf(input), input["limit"] === undefined ? undefined : Number(input["limit"]))),
    cap,
  );
  reg.notes.push(REPO_TOOLS_NOTE);
}

/** GET a public page for the model, through the SSRF guard in safe-fetch.ts. */
export async function fetchPage(url: string, userAgent?: string, deps: SafeFetchDeps = {}): Promise<unknown> {
  const res = await safeFetch(url, { headers: { "User-Agent": userAgent ?? "artemis-agent (+https://github.com/built-for-devs/artemis-agent)" } }, deps);
  return {
    url: res.url,
    status: res.status,
    content_type: res.headers["content-type"] ?? null,
    body: res.body.slice(0, PAGE_BODY_CHARS),
    truncated: res.truncated || res.body.length > PAGE_BODY_CHARS,
  };
}

const PAGE_BODY_CHARS = 60_000;

/** Longest patch per file the model sees. */
export const PATCH_PROMPT_CHARS = 4_000;

function cutPatch<T extends { patch?: string }>(file: T): T & { patch_truncated?: boolean } {
  if (!file.patch || file.patch.length <= PATCH_PROMPT_CHARS) return file;
  return { ...file, patch: `${file.patch.slice(0, PATCH_PROMPT_CHARS)}\n[patch cut at ${PATCH_PROMPT_CHARS} characters]`, patch_truncated: true };
}

function stripSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _schema, ...rest } = schema;
  return rest;
}
