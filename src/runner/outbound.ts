// Outbound actions on decisions: what a person approves is exactly what carry-out runs.
// When the runner creates a decision whose action carries params.connector, the params are
// validated (the job declared the connector, recipients and repos are allowed), normalised
// to the connector schema, rendered in full into the decision summary and sealed with
// params.payload_sha256. Carry-out recomputes the hash and refuses anything that differs.
import { createHash } from "node:crypto";
import type { ArtemisConfig } from "../config.ts";
import { GitHubConnector } from "../connectors/github.ts";
import type { FetchLike } from "../connectors/http.ts";
import { BRANCH_PREFIX, OutboundActionSchema, type ConnectorName, type OutboundAction } from "../connectors/index.ts";
import { allowedRepos } from "../connectors/repos.ts";

/** The job tool scope that lets a job raise decisions for each connector. */
export const CONNECTOR_SCOPES: Readonly<Record<ConnectorName, string>> = Object.freeze({
  linkedin: "linkedin.post",
  x: "x.post",
  email: "email.send",
  github: "github.pullRequest",
});

export const HASH_KEY = "payload_sha256";

/** Quiver's limit on a decision summary. */
export const SUMMARY_MAX_CHARS = 10_000;

/** JSON with object keys sorted at every level, so the same params always hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** sha256 of the canonical JSON of every param except the hash itself. */
export function payloadHash(params: Record<string, unknown>): string {
  const { [HASH_KEY]: _hash, ...rest } = params;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

/** Params with their hash attached (the runner's last step; tests use it to build decisions). */
export function sealPayload(params: Record<string, unknown>): Record<string, unknown> {
  const { [HASH_KEY]: _old, ...rest } = params;
  return { ...rest, [HASH_KEY]: payloadHash(rest) };
}

export type Verified = { ok: true; action: OutboundAction } | { ok: false; reason: string };

/** Carry-out's check: the hash is present, matches, and the params still parse. */
export function verifyPayload(params: Record<string, unknown>): Verified {
  const given = params[HASH_KEY];
  if (typeof given !== "string" || given === "") {
    return { ok: false, reason: `outbound action has no ${HASH_KEY}; the agent only carries out payloads it showed the approver` };
  }
  if (given !== payloadHash(params)) return { ok: false, reason: "outbound payload does not match what the approver saw (payload_sha256 differs)" };
  const { [HASH_KEY]: _hash, ...rest } = params;
  const parsed = OutboundActionSchema.safeParse(rest);
  if (!parsed.success) return { ok: false, reason: `outbound action params are invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}` };
  return { ok: true, action: parsed.data };
}

const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Every email address found anywhere in a value (Quiver context, integrations). */
export function emailsIn(value: unknown, depth = 0, out = new Set<string>()): Set<string> {
  if (depth > 12 || value === null || value === undefined) return out;
  if (typeof value === "string") {
    for (const m of value.match(EMAIL_IN_TEXT) ?? []) out.add(m.toLowerCase());
  } else if (Array.isArray(value)) {
    for (const v of value) emailsIn(v, depth + 1, out);
  } else if (typeof value === "object") {
    for (const v of Object.values(value)) emailsIn(v, depth + 1, out);
  }
  return out;
}

/** A repo file path a pull request may write: relative, no "..", nothing under .github/. */
export function pathProblem(path: string): string | null {
  if (path.startsWith("/") || path.includes("\\")) return `path ${path} must be relative`;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return `path ${path} has an empty, "." or ".." segment`;
  if (segments[0]!.toLowerCase() === ".github") return `path ${path} is under .github/, which the agent never changes`;
  return null;
}

export interface PrepareDeps {
  config: ArtemisConfig;
  /** The job's declared tool scopes. */
  scopes: readonly string[];
  /** Addresses already in Quiver context and integrations (read only when an email is proposed). */
  knownEmails: () => Promise<Set<string>>;
  fetch?: FetchLike;
}

export type Prepared = { ok: true; params: Record<string, unknown>; payload: string } | { ok: false; connector: string; reason: string };

/** Validates, normalises, renders and seals a proposed outbound action. */
export async function prepareOutbound(raw: Record<string, unknown>, deps: PrepareDeps): Promise<Prepared> {
  const connector = String(raw["connector"]);
  const { [HASH_KEY]: _ignored, ...proposed } = raw;
  const parsed = OutboundActionSchema.safeParse(proposed);
  if (!parsed.success) {
    return { ok: false, connector, reason: `the ${connector} action is not a valid outbound action: ${parsed.error.issues.map((i) => `${i.path.join(".") || "connector"} ${i.message}`).join("; ")}` };
  }
  const action = parsed.data;
  const scope = CONNECTOR_SCOPES[action.connector];
  if (!deps.scopes.includes(scope)) return { ok: false, connector, reason: `the job does not declare ${scope}, so it cannot raise ${action.connector} actions` };

  if (action.connector === "email") {
    const allowed = new Set(Object.values(deps.config.connectors.emailLists).flat().map((e) => e.toLowerCase()));
    const unknown = action.to.filter((t) => !allowed.has(t.toLowerCase()));
    if (unknown.length > 0) {
      const known = await deps.knownEmails();
      const still = unknown.filter((t) => !known.has(t.toLowerCase()));
      if (still.length > 0) return { ok: false, connector, reason: `email recipients ${still.join(", ")} are not in connectors.emailLists or in Quiver context or integrations` };
    }
  }
  if (action.connector === "github") {
    if (!allowedRepos(deps.config).includes(action.repo.toLowerCase())) {
      return { ok: false, connector, reason: `pull requests go only to watch.repos or watch.siteRepos; ${action.repo} is neither` };
    }
    const bad = action.files.map((f) => pathProblem(f.path)).find((p) => p !== null);
    if (bad) return { ok: false, connector, reason: bad };
  }

  const params = sealPayload(action as unknown as Record<string, unknown>);
  const payload = await renderPayload(action, String(params[HASH_KEY]), deps);
  if (payload.length > SUMMARY_MAX_CHARS - 200) {
    return { ok: false, connector, reason: `the ${action.connector} payload is ${payload.length} characters rendered, too long to show in full on the decision` };
  }
  return { ok: true, params, payload };
}

/** Line-count diff of a file change: lines added and removed, counted as multisets. */
export function lineDiff(before: string, after: string): { added: number; removed: number } {
  const count = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (const line of s.split("\n")) m.set(line, (m.get(line) ?? 0) + 1);
    return m;
  };
  const a = count(before);
  const b = count(after);
  let added = 0;
  let removed = 0;
  for (const [line, n] of b) added += Math.max(0, n - (a.get(line) ?? 0));
  for (const [line, n] of a) removed += Math.max(0, n - (b.get(line) ?? 0));
  return { added, removed };
}

async function diffLine(gh: GitHubConnector | null, repo: string, base: string | undefined, file: { path: string; content: string }): Promise<string> {
  const lines = file.content.split("\n").length;
  if (!gh) return `${file.path}: ${lines} lines, ${Buffer.byteLength(file.content)} bytes (current content not read)`;
  try {
    const current = await gh.fileText(repo, file.path, base);
    if (current === undefined) return `${file.path}: new file, +${lines} lines`;
    const { added, removed } = lineDiff(current, file.content);
    return `${file.path}: modified, +${added} -${removed} lines`;
  } catch {
    return `${file.path}: ${lines} lines, ${Buffer.byteLength(file.content)} bytes (current content could not be read)`;
  }
}

/** The full payload as the approver reads it on the decision. */
export async function renderPayload(action: OutboundAction, hash: string, deps: Pick<PrepareDeps, "config" | "fetch">): Promise<string> {
  const lines: string[] = [];
  switch (action.connector) {
    case "linkedin":
    case "x":
      lines.push(`On a yes the agent posts this to ${action.connector === "x" ? "X" : "LinkedIn"}, exactly:`, "", action.text);
      break;
    case "email":
      lines.push(
        "On a yes the agent sends this email, exactly:",
        `From: ${deps.config.connectors.emailFrom ?? "(connectors.emailFrom)"}`,
        `To: ${action.to.join(", ")}`,
        `Subject: ${action.subject}`,
        "",
        ...(action.text ? [action.text] : []),
        ...(action.html ? ["", "HTML body:", action.html] : []),
      );
      break;
    case "github": {
      const token = deps.config.connectors.github;
      const gh = token ? new GitHubConnector({ token, timeoutMs: deps.config.http.timeoutMs, ...(deps.fetch ? { fetch: deps.fetch } : {}) }) : null;
      const diffs: string[] = [];
      for (const f of action.files) diffs.push(`- ${await diffLine(gh, action.repo, action.base, f)}`);
      lines.push(
        "On a yes the agent opens this pull request, exactly:",
        `Repo: ${action.repo}`,
        `Base: ${action.base ?? "the default branch"}`,
        `Branch: ${BRANCH_PREFIX}<this decision's id>`,
        `Title: ${action.title}`,
        "Body:",
        action.body,
        "Files:",
        ...diffs,
      );
      break;
    }
  }
  lines.push("", `payload sha256: ${hash}`);
  return lines.join("\n");
}

/** The slice of a decision this module rewrites (NewDecision from the Quiver client). */
interface DecisionDraft {
  type: "yes_no" | "pick_one" | "answer" | "yes_with_changes";
  question: string;
  summary?: string;
  reason?: string;
  idempotency_key: string;
  created_by: string;
  action?: { skill: string; params: Record<string, unknown> };
}

const QUESTION_MAX_CHARS = 500;

/**
 * Applies the outbound rules to the decisions a run is about to create: every decision with
 * params.connector is sealed with its full payload shown first in the summary, or replaced
 * by an `answer` decision saying why the action was refused.
 */
export async function sealOutboundDecisions<D extends DecisionDraft>(decisions: D[], deps: PrepareDeps & { skillName: string }): Promise<D[]> {
  const out: D[] = [];
  for (const d of decisions) {
    const params = d.action?.params;
    if (!params || params["connector"] === undefined) {
      out.push(d);
      continue;
    }
    const prepared = await prepareOutbound(params, deps);
    if (prepared.ok) {
      const rest = (d.summary ?? "").trim();
      const room = SUMMARY_MAX_CHARS - prepared.payload.length - 8;
      const tail = rest ? `\n\n---\n${rest.length > room ? `${rest.slice(0, Math.max(0, room - 13))}\n[summary cut]` : rest}` : "";
      out.push({ ...d, summary: `${prepared.payload}${tail}`, action: { skill: d.action!.skill, params: prepared.params } });
      continue;
    }
    const question = `${deps.skillName} proposed a ${prepared.connector} action that the agent refused: ${prepared.reason}. What should it do instead?`;
    out.push({
      ...d,
      type: "answer",
      question: question.length > QUESTION_MAX_CHARS ? `${question.slice(0, QUESTION_MAX_CHARS - 1)}…` : question,
      summary: `The refused decision was: ${d.question}`,
      reason: prepared.reason,
      idempotency_key: `${d.idempotency_key}:refused`,
      action: { skill: d.action!.skill, params: Object.fromEntries(Object.entries(params).filter(([k]) => k === "artifact_id")) },
    });
  }
  return out;
}

/** Addresses in Quiver context and integrations, read once per run when an email is proposed. */
export function knownEmailsFrom(read: { context: () => Promise<unknown>; integrations: () => Promise<unknown> }): () => Promise<Set<string>> {
  let cached: Promise<Set<string>> | undefined;
  return () =>
    (cached ??= (async () => {
      const found = new Set<string>();
      for (const source of [read.context, read.integrations]) {
        try {
          emailsIn(await source(), 0, found);
        } catch (err) {
          if (["AuthError", "QuiverUnreachableError"].includes((err as Error).name)) throw err;
        }
      }
      return found;
    })());
}
