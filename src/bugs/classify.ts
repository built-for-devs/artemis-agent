// Which failures are product bugs. Conservative on purpose: refusals, limits, auth, rate
// limits, spend caps, outages, timeouts and the model's own mistakes are normal outcomes and
// never become a report. Pure: an event in, a draft (or null) out.
import { ConfigError, GovernanceRefusedError, QuiverToolError, SkillLoadError, SkillsUnavailableError, statusOf, AuthError, DecisionRequiredError, QuiverUnreachableError, RateLimitError, SpendCapError, SpendUnavailableError, TimeoutError } from "../errors.ts";
import { REPORT_BUG_TOOL, type BugArea, type BugKind } from "./contract.ts";

export type BugEvent =
  | { source: "tool_error"; tool: string; message: string; via: "model" | "code"; skill?: string | undefined; job?: string | undefined }
  | { source: "run_failed"; step: string; error: unknown; skill?: string | undefined; job?: string | undefined }
  | { source: "crash"; error: unknown; skill?: string | undefined; job?: string | undefined }
  | { source: "refusal"; reason: string; tool?: string | undefined; skill?: string | undefined; job?: string | undefined };

/** A bug before redaction: every string here is raw and is redacted before it leaves. */
export interface BugDraft {
  title: string;
  area: BugArea;
  kind: BugKind;
  tool?: string | undefined;
  skill?: string | undefined;
  job?: string | undefined;
  error: string;
  details: string;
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

/** Normal outcomes and outages: the job, the host or a provider, not a product bug. */
function isNormal(err: unknown): boolean {
  if (NORMAL_ERRORS.some((cls) => err instanceof cls)) return true;
  const name = err instanceof Error ? err.name : "";
  if (["RateLimitStop", "BlockedUrlError", "AbortError"].includes(name)) return true;
  if (statusOf(err) !== undefined) return true;
  const message = err instanceof Error ? err.message : String(err);
  return NETWORK.test(message) || /\brun refused\b/i.test(message);
}

function isProgrammingError(err: unknown): boolean {
  return err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stack frames of the agent's own code, as paths inside the package; other frames are dropped. */
export function packageFrames(err: unknown, max = 10): string[] {
  const stack = err instanceof Error ? (err.stack ?? "") : "";
  const frames: string[] = [];
  for (const line of stack.split("\n").slice(1)) {
    const m = /^\s*at (?:(.+?) \()?(.+?)\)?$/.exec(line);
    if (!m) continue;
    const where = /((?:dist\/)?src\/[^\s():]+:\d+:\d+)/.exec(m[2]!)?.[1] ?? (m[2]!.startsWith("node:") ? m[2]! : null);
    if (!where) continue;
    const fn = m[1] && /^[\w.$<> [\]]+$/.test(m[1]) ? `${m[1]} ` : "";
    frames.push(`at ${fn}(${where})`);
    if (frames.length >= max) break;
  }
  return frames;
}

function firstLine(s: string): string {
  return (s.split("\n")[0] ?? "").trim();
}

function toolDraft(tool: string, message: string, ctx: { skill?: string | undefined; job?: string | undefined }, details: string[]): BugDraft {
  return {
    title: `${tool} returned an unexpected error: ${firstLine(message)}`,
    area: tool === "get_skill" || tool === "list_skills" ? "artemis" : "quiver",
    kind: "tool_error",
    tool,
    skill: ctx.skill,
    job: ctx.job,
    error: message,
    details: details.join("\n"),
  };
}

function runFailed(event: Extract<BugEvent, { source: "run_failed" }>): BugDraft | null {
  const err = unwrap(event.error);
  const subject = event.skill ?? event.job ?? "a job";
  if (err instanceof QuiverToolError) {
    const message = err.message.startsWith(`${err.tool}: `) ? err.message.slice(err.tool.length + 2) : err.message;
    if (isExpectedToolError(err.tool, message, "code")) return null;
    return toolDraft(err.tool, message, event, [`Step: ${event.step}`, "Source: agent code"]);
  }
  if (err instanceof SkillLoadError) {
    const cause = err.cause;
    if (cause !== undefined && isNormal(unwrap(cause))) return null;
    return { title: `${subject} could not load its skill: ${firstLine(err.message)}`, area: "artemis", kind: "run_failed", skill: event.skill, job: event.job, error: err.message, details: `Step: ${event.step}` };
  }
  if (isNormal(err)) return null;
  const programming = isProgrammingError(err);
  const area: BugArea = event.step === "pre" ? "unknown" : err instanceof Error && err.name === "ZodError" ? "unknown" : "artemis-agent";
  const frames = area === "artemis-agent" ? packageFrames(err) : [];
  return {
    title: `${subject} run failed at ${event.step}: ${firstLine(messageOf(err))}`,
    area,
    kind: programming ? "crash" : "run_failed",
    skill: event.skill,
    job: event.job,
    error: messageOf(err),
    details: [`Step: ${event.step}`, `Error type: ${err instanceof Error ? err.name : typeof err}`, ...(frames.length ? ["Stack:", ...frames] : [])].join("\n"),
  };
}

export function classify(event: BugEvent): BugDraft | null {
  switch (event.source) {
    case "tool_error":
      if (isExpectedToolError(event.tool, event.message, event.via)) return null;
      return toolDraft(event.tool, event.message, event, [`Source: ${event.via === "model" ? "a tool call the model made" : "agent code"}`]);
    case "run_failed":
      return runFailed(event);
    case "crash": {
      const err = unwrap(event.error);
      if (isNormal(err)) return null;
      const frames = packageFrames(err);
      return {
        title: `artemis-agent crashed: ${firstLine(messageOf(err))}`,
        area: "artemis-agent",
        kind: "crash",
        skill: event.skill,
        job: event.job,
        error: messageOf(err),
        details: [`Error type: ${err instanceof Error ? err.name : typeof err}`, ...(frames.length ? ["Stack:", ...frames] : [])].join("\n"),
      };
    }
    case "refusal": {
      const reason = event.reason.trim();
      // Only a reason that reads like a server fault; paused, locked, limits and anything unfamiliar are left alone.
      if (!SERVER_FAULT.test(reason) || NORMAL_REFUSAL_EXACT.test(reason)) return null;
      const tool = event.tool ?? "run_started";
      return { title: `${tool} refused a run: ${firstLine(reason)}`, area: "quiver", kind: "refusal", tool, skill: event.skill, job: event.job, error: reason, details: "A run was refused with a reason that is not paused, locked or already_ran_today." };
    }
  }
}
