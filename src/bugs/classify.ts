// Which failures are product bugs. Conservative on purpose: refusals, limits, auth, rate
// limits, spend caps, outages, timeouts, the model's own mistakes and the local environment
// (system, filesystem and JSON errors, a client's own code) are not. A run failure or crash is
// a bug only when it is a programming error (TypeError, ReferenceError, RangeError) or was
// thrown inside the artemis-agent package. Pure: an event in, a draft (or null) out.
import { join, relative, sep } from "node:path";
import { AuthError, ConfigError, DecisionRequiredError, GovernanceRefusedError, QuiverToolError, QuiverUnreachableError, RateLimitError, SkillLoadError, SkillsUnavailableError, SpendCapError, SpendUnavailableError, statusOf, TimeoutError } from "../errors.ts";
import { packageRoot } from "../paths.ts";
import { REPORT_BUG_TOOL, type BugArea, type BugKind } from "./contract.ts";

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
  frames?: string[] | undefined;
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
export function isExpectedToolError(tool: string, message: string, via: "model" | "code"): boolean {
  if (tool === REPORT_BUG_TOOL) return true;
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
  const message = err instanceof Error ? err.message : String(err);
  return NETWORK.test(message) || /\brun refused\b/i.test(message);
}

function isProgrammingError(err: unknown): boolean {
  return err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

function toolDraft(tool: string, message: string, ctx: { skill?: string | undefined; job?: string | undefined; step?: string | undefined }, source: string): BugDraft {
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
  };
}

/** A failure that is the agent's bug: a programming error (not in a client's pre step), or anything thrown inside the package. */
function isAgentBug(err: unknown, step: string | undefined): boolean {
  if (isNormal(err)) return false;
  if (thrownInPackage(err)) return true;
  return isProgrammingError(err) && step !== "pre";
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
    return { summary: `${subject} could not load its skill`, area: "artemis", kind: "run_failed", skill: event.skill, job: event.job, error: err.message, step: event.step, errorType: "SkillLoadError" };
  }
  if (!isAgentBug(err, event.step)) return null;
  return {
    summary: `${subject} run failed at ${event.step}`,
    area: "artemis-agent",
    kind: isProgrammingError(err) ? "crash" : "run_failed",
    skill: event.skill,
    job: event.job,
    error: messageOf(err),
    step: event.step,
    errorType: err instanceof Error ? err.name : typeof err,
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
      if (!isAgentBug(err, undefined)) return null;
      return { summary: "artemis-agent crashed", area: "artemis-agent", kind: "crash", skill: event.skill, job: event.job, error: messageOf(err), errorType: err instanceof Error ? err.name : typeof err, frames: packageFrames(err) };
    }
    case "refusal": {
      const reason = event.reason.trim();
      // Only a reason that reads like a server fault; paused, locked, limits and anything unfamiliar are left alone.
      if (!SERVER_FAULT.test(reason) || NORMAL_REFUSAL_EXACT.test(reason)) return null;
      const tool = event.tool ?? "run_started";
      return { summary: `${tool} refused a run`, area: "quiver", kind: "refusal", tool, skill: event.skill, job: event.job, error: reason };
    }
  }
}

export { firstLine };
