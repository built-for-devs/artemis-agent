// Which failures are product bugs. Conservative on purpose: refusals, limits, auth, rate
// limits, spend caps, outages, timeouts, the model's own mistakes and the local environment
// (system, filesystem and JSON errors, a client's own code) are not. A run failure or crash is
// a bug only when it is a programming error (TypeError, ReferenceError, RangeError) or was
// thrown inside the artemis-agent package; a programming error thrown in the client's own code
// (its jobs or config) is area "unknown", not an artemis-agent bug. Pure: an event in, a draft
// (or null) out.
import { join, relative, sep } from "node:path";
import { AuthError, ConfigError, DecisionRequiredError, GovernanceRefusedError, QuiverToolError, QuiverUnreachableError, RateLimitError, SkillLoadError, SkillsUnavailableError, SpendCapError, SpendUnavailableError, statusOf, TimeoutError } from "../errors.ts";
import { packageRoot } from "../paths.ts";
import { REPORT_BUG_TOOL, type BugArea, type BugKind } from "./contract.ts";
import { MAX_REDACT_INPUT } from "./redact.ts";

export type BugEvent =
  | { source: "tool_error"; tool: string; message: string; via: "model" | "code"; skill?: string | undefined; job?: string | undefined }
  | { source: "run_failed"; step: string; error: unknown; skill?: string | undefined; job?: string | undefined }
  | { source: "crash"; error: unknown; skill?: string | undefined; job?: string | undefined }
  | { source: "refusal"; reason: string; tool?: string | undefined; skill?: string | undefined; job?: string | undefined };

/**
 * A bug before redaction. `error` is raw; every other field is structured (names from fixed
 * sets, error type names, package-relative stack frames). The report title is
 * `<summary>: <first line of the error>`.
 */
export interface BugDraft {
  summary: string;
  area: BugArea;
  kind: BugKind;
  tool?: string | undefined;
  skill?: string | undefined;
  job?: string | undefined;
  error: string;
  step?: string | undefined;
  /** "a tool call the model made" or "agent code". */
  source?: string | undefined;
  errorType?: string | undefined;
  /** An error code (Node's code, Quiver's error code or an HTTP status), when there is one. */
  code?: string | undefined;
  frames?: string[] | undefined;
}

const CODE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,48}$/;
/** A code Quiver put in its error text: {"code":"internal_error"}, code=..., error_code: ... */
const TEXT_CODE = /["']?(?:error_?code|errorCode|code)["']?\s{0,4}[:=]\s{0,4}["']?([A-Za-z][A-Za-z0-9_.-]{1,48})/;
const TEXT_STATUS = /\b(?:status|http)\W{0,3}([1-5]\d\d)\b/i;

/** The code in a tool error's text, or its HTTP status. */
function codeInText(message: string): string | undefined {
  return TEXT_CODE.exec(message)?.[1] ?? TEXT_STATUS.exec(message)?.[1];
}

/** An error object's code (string or number), or its HTTP status. */
function codeOf(err: unknown): string | undefined {
  const raw = (err as { code?: unknown } | null)?.code;
  const code = typeof raw === "string" || typeof raw === "number" ? String(raw) : undefined;
  if (code && CODE_SHAPE.test(code)) return code;
  const status = statusOf(err);
  return status === undefined ? undefined : String(status);
}

function clampText(s: string): string {
  return s.length > MAX_REDACT_INPUT ? s.slice(0, MAX_REDACT_INPUT) : s;
}

/** Quiver answers that are working as designed. */
const EXPECTED_TOOL_ERROR = [
  /missing_sections/i,
  /\bdoors?\b/i,
  /\b(locked|paused|already_ran_today|already ran today)\b/i,
  /\brefus/i,
  /\balready[ _](done|failed|answered|pending|exists|completed|closed)\b/i,
  /\bnot[ _]found\b|\bno such\b|does not exist|doesn't exist|\bno rubric\b/i,
  /\b(conflict|expired)\b/i,
  /\bunknown tool\b|method not found/i,
  /\b(429|too many requests|rate limit(ed)?)\b/i,
  /\b(401|403|unauthori[sz]ed|forbidden)\b/i,
  /\b(quota|limit reached|limit exceeded|over the limit|cap reached)\b/i,
];

/** What a server fault looks like when it reaches the model as a tool result. */
const SERVER_FAULT = /\b(internal (server )?error|unexpected error|unhandled|exception|stack trace|(type|reference|syntax)error|cannot read propert|is not a function|undefined is not|null value|database|prisma|sql|something went wrong|bad gateway|service unavailable|gateway timeout)\b|\b(status|http|error|code)\W{0,3}5\d\d\b/i;

/** zod-shaped validation messages: the caller sent bad arguments. */
const VALIDATION = /(^|; )[\w.[\]]+: (invalid|required|too (small|big)|expected|must|unrecognized)/i;

const NETWORK = /(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|network error)/i;

/** Quiver's documented refusal reasons. */
const NORMAL_REFUSAL_EXACT = /^(paused|locked|already_ran_today|refused)$/i;

/**
 * True when a Quiver tool error is expected. A model-made call reports only a server fault:
 * anything else (bad arguments, a refusal, a missing id) is the model's to fix.
 */
export function isExpectedToolError(tool: string, rawMessage: string, via: "model" | "code"): boolean {
  if (tool === REPORT_BUG_TOOL) return true;
  const message = clampText(rawMessage);
  if (via === "model" && !SERVER_FAULT.test(message)) return true;
  if (VALIDATION.test(message) && !SERVER_FAULT.test(message)) {
    // create_decision's arguments come from the model's finish payload: its validation errors are the model's.
    return tool === "create_decision";
  }
  return EXPECTED_TOOL_ERROR.some((re) => re.test(message)) && !/internal (server )?error/i.test(message);
}

function unwrap(err: unknown): unknown {
  let e = err;
  for (let i = 0; i < 5 && e && typeof e === "object" && "original" in e; i += 1) e = (e as { original: unknown }).original;
  return e;
}

const NORMAL_ERRORS = [AuthError, RateLimitError, SpendCapError, SpendUnavailableError, QuiverUnreachableError, TimeoutError, GovernanceRefusedError, DecisionRequiredError, ConfigError, SkillsUnavailableError];

/** Normal outcomes, outages and the local environment: not a product bug. */
function isNormal(err: unknown): boolean {
  if (NORMAL_ERRORS.some((cls) => err instanceof cls)) return true;
  const name = err instanceof Error ? err.name : "";
  if (["RateLimitStop", "BlockedUrlError", "AbortError"].includes(name)) return true;
  if (statusOf(err) !== undefined) return true;
  // Node system and filesystem errors: ENOENT, EACCES, EADDRINUSE, EPIPE...
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return true;
  const message = messageOf(err);
  return NETWORK.test(message) || /\brun refused\b/i.test(message);
}

function isProgrammingError(err: unknown): boolean {
  return err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError;
}

function messageOf(err: unknown): string {
  return clampText(err instanceof Error ? err.message : String(err));
}

interface Frame {
  fn: string;
  path: string;
}

function framesOf(err: unknown): Frame[] {
  const stack = err instanceof Error ? (err.stack ?? "") : "";
  const out: Frame[] = [];
  for (const line of stack.split("\n").slice(1)) {
    const m = /^\s*at (?:(.+?) \()?(.+?)\)?$/.exec(line);
    if (m) out.push({ fn: m[1] ?? "", path: m[2]!.replace(/^file:\/\//, "") });
  }
  return out;
}

const INSTALLED = /[\\/]node_modules[\\/]artemis-agent[\\/]((?:dist[\\/])?src[\\/].+)$/;

/** The frame's path inside the package (src/... or dist/src/...), or null when it is not the package's own code. */
function packagePath(path: string): string | null {
  const installed = INSTALLED.exec(path);
  if (installed) return installed[1]!.split(sep).join("/");
  const root = packageRoot();
  for (const dir of [join(root, "src"), join(root, "dist", "src")]) {
    if (path.startsWith(dir + sep)) return relative(root, path).split(sep).join("/");
  }
  return null;
}

/** True when the error was thrown in the package: its first frame outside Node and other libraries is the package's. */
function thrownInPackage(err: unknown): boolean {
  const first = framesOf(err).find((f) => !f.path.startsWith("node:") && (!/[\\/]node_modules[\\/]/.test(f.path) || INSTALLED.test(f.path)));
  return first !== undefined && packagePath(first.path) !== null;
}

/** Stack frames of the package's own code, as package-relative paths; every other frame is dropped. */
export function packageFrames(err: unknown, max = 10): string[] {
  const frames: string[] = [];
  for (const f of framesOf(err)) {
    const where = packagePath(f.path);
    if (!where) continue;
    const fn = f.fn && /^[\w.$<> [\]]+$/.test(f.fn) ? `${f.fn} ` : "";
    frames.push(`at ${fn}(${where})`);
    if (frames.length >= max) break;
  }
  return frames;
}

function firstLine(s: string): string {
  return (s.split("\n")[0] ?? "").trim();
}

function toolDraft(tool: string, rawMessage: string, ctx: { skill?: string | undefined; job?: string | undefined; step?: string | undefined }, source: string): BugDraft {
  const message = clampText(rawMessage);
  return {
    summary: `${tool} returned an unexpected error`,
    area: tool === "get_skill" || tool === "list_skills" ? "artemis" : "quiver",
    kind: "tool_error",
    tool,
    skill: ctx.skill,
    job: ctx.job,
    error: message,
    step: ctx.step,
    source,
    errorType: "tool_error",
    code: codeInText(message),
  };
}

/**
 * Where a failure belongs, or null when it is not a bug: anything thrown inside the package is
 * the agent's; a programming error thrown in the client's own code (its jobs, its config) is
 * "unknown"; anything else from outside the package is the client's environment.
 */
function bugArea(err: unknown): BugArea | null {
  if (isNormal(err)) return null;
  if (thrownInPackage(err)) return "artemis-agent";
  return isProgrammingError(err) ? "unknown" : null;
}

function runFailed(event: Extract<BugEvent, { source: "run_failed" }>): BugDraft | null {
  const err = unwrap(event.error);
  const subject = event.skill ?? event.job ?? "a job";
  if (err instanceof QuiverToolError) {
    const message = err.message.startsWith(`${err.tool}: `) ? err.message.slice(err.tool.length + 2) : err.message;
    if (isExpectedToolError(err.tool, message, "code")) return null;
    return toolDraft(err.tool, message, event, "agent code");
  }
  if (err instanceof SkillLoadError) {
    const cause = err.cause;
    if (cause !== undefined && isNormal(unwrap(cause))) return null;
    return { summary: `${subject} could not load its skill`, area: "artemis", kind: "run_failed", skill: event.skill, job: event.job, error: messageOf(err), step: event.step, errorType: "SkillLoadError" };
  }
  const area = bugArea(err);
  if (!area) return null;
  return {
    summary: `${subject} run failed at ${event.step}`,
    area,
    kind: isProgrammingError(err) ? "crash" : "run_failed",
    skill: event.skill,
    job: event.job,
    error: messageOf(err),
    step: event.step,
    errorType: err instanceof Error ? err.name : typeof err,
    code: codeOf(err),
    frames: packageFrames(err),
  };
}

export function classify(event: BugEvent): BugDraft | null {
  switch (event.source) {
    case "tool_error":
      if (isExpectedToolError(event.tool, event.message, event.via)) return null;
      return toolDraft(event.tool, event.message, event, event.via === "model" ? "a tool call the model made" : "agent code");
    case "run_failed":
      return runFailed(event);
    case "crash": {
      const err = unwrap(event.error);
      const area = bugArea(err);
      if (!area) return null;
      return { summary: "artemis-agent crashed", area, kind: "crash", skill: event.skill, job: event.job, error: messageOf(err), errorType: err instanceof Error ? err.name : typeof err, code: codeOf(err), frames: packageFrames(err) };
    }
    case "refusal": {
      const reason = clampText(event.reason).trim();
      // Only a reason that reads like a server fault; paused, locked, limits and anything unfamiliar are left alone.
      if (!SERVER_FAULT.test(reason) || NORMAL_REFUSAL_EXACT.test(reason)) return null;
      const tool = event.tool ?? "run_started";
      return { summary: `${tool} refused a run`, area: "quiver", kind: "refusal", tool, skill: event.skill, job: event.job, error: reason, errorType: "refusal", code: codeInText(reason) };
    }
  }
}

export { firstLine };
