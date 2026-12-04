// Error types shared across the agent. Every external failure is mapped to one
// of these so the runner can decide: fail with a decision, pause, back off, or stop.

export class ArtemisError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ConfigError extends ArtemisError {}

/** A 401 or 403 (or Treg's 402 payment challenge) from Quiver, a model provider, Treg or a connector. */
export class AuthError extends ArtemisError {
  readonly service: string;
  readonly status: number | undefined;
  constructor(service: string, status: number | undefined, message?: string, options?: { cause?: unknown }) {
    super(message ?? `auth ${service}${status ? ` (${status})` : ""}`, options);
    this.service = service;
    this.status = status;
  }
}

/** A 429 or a provider's documented limit. */
export class RateLimitError extends ArtemisError {
  readonly service: string;
  readonly retryAfterSec: number | undefined;
  constructor(service: string, retryAfterSec?: number, message?: string) {
    super(message ?? `rate limited by ${service}`);
    this.service = service;
    this.retryAfterSec = retryAfterSec;
  }
}

export class SpendCapError extends ArtemisError {
  readonly scope: "job" | "day";
  readonly capUsd: number;
  readonly spentUsd: number;
  constructor(scope: "job" | "day", capUsd: number, spentUsd: number) {
    super(`spend cap reached: ${scope} cap $${capUsd.toFixed(2)}, spent $${spentUsd.toFixed(4)}`);
    this.scope = scope;
    this.capUsd = capUsd;
    this.spentUsd = spentUsd;
  }
}

/** Today's spend could not be read, so the day cap cannot be enforced: the run stops. */
export class SpendUnavailableError extends ArtemisError {
  constructor(detail: string) {
    super(`spend unavailable: ${detail}`);
  }
}

export class QuiverUnreachableError extends ArtemisError {}

export class QuiverToolError extends ArtemisError {
  readonly tool: string;
  constructor(tool: string, message: string) {
    super(`${tool}: ${message}`);
    this.tool = tool;
  }
}

/** Raised when code asks the Quiver client for a tool the agent is never allowed to call. */
export class ForbiddenToolError extends ArtemisError {
  readonly tool: string;
  constructor(tool: string) {
    super(`the agent never calls ${tool}`);
    this.tool = tool;
  }
}

/** Raised when an outbound connector call is attempted without a completed decision id. */
export class DecisionRequiredError extends ArtemisError {}

export class GovernanceRefusedError extends ArtemisError {}

export class TimeoutError extends ArtemisError {}

/** A hosted run stopped its work because the time it had was used up (not because a step broke). */
export class HostDeadlineError extends TimeoutError {}

/** A model's reply hit its token limit twice, so its JSON (or list) is incomplete. */
export class OutputCutOffError extends ArtemisError {
  readonly step: string;
  readonly maxTokens: number;
  constructor(step: string, maxTokens: number) {
    super(`The ${step}'s output was cut off at ${maxTokens} tokens.`);
    this.step = step;
    this.maxTokens = maxTokens;
  }
}

/** The one message for a Quiver that does not serve list_skills and get_skill. */
export const SKILLS_UNAVAILABLE = "Quiver doesn't serve Artemis skills: upgrade Quiver or set ARTEMIS_SKILLS_DIR";

/** Quiver does not list, or does not know, the skill tools. */
export class SkillsUnavailableError extends ArtemisError {
  constructor(options?: { cause?: unknown }) {
    super(SKILLS_UNAVAILABLE, options);
  }
}

/** Loading a skill failed after get_skill may have opened a run; runId is that run, to close. */
export class SkillLoadError extends ArtemisError {
  readonly runId: string | null;
  constructor(message: string, runId: string | null, options?: { cause?: unknown }) {
    super(message, options);
    this.runId = runId;
  }
}

/** Retry-After as seconds: delta-seconds or an HTTP date (RFC 9110 §10.2.3). Undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null | undefined, now: Date = new Date()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed);
    return sec > 0 ? sec : undefined;
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  const sec = Math.ceil((at - now.getTime()) / 1000);
  return sec > 0 ? sec : undefined;
}

function headerOf(err: Record<string, unknown>, name: string): string | undefined {
  const h = err["headers"] ?? (err["response"] as Record<string, unknown> | undefined)?.["headers"];
  if (!h || typeof h !== "object") return undefined;
  if (typeof (h as Headers).get === "function") return (h as Headers).get(name) ?? undefined;
  const v = (h as Record<string, unknown>)[name];
  return typeof v === "string" ? v : undefined;
}

/** Reads an HTTP status from the many shapes SDK errors use. */
export function statusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as Record<string, unknown>;
  for (const key of ["status", "statusCode", "code"]) {
    const v = e[key];
    if (typeof v === "number" && v >= 100 && v < 600) return v;
  }
  const response = e["response"];
  if (typeof response === "object" && response !== null) {
    const s = (response as Record<string, unknown>)["status"];
    if (typeof s === "number") return s;
  }
  return undefined;
}

/** Maps a raw failure from a named service to AuthError or RateLimitError where it applies. */
export function toServiceError(service: string, err: unknown): Error {
  if (err instanceof ArtemisError) return err;
  const status = statusOf(err);
  const message = err instanceof Error ? err.message : String(err);
  if (status === 401 || status === 403) return new AuthError(service, status, `auth ${service}: ${message}`, { cause: err });
  if (status === 429) {
    const retry = typeof err === "object" && err !== null ? parseRetryAfter(headerOf(err as Record<string, unknown>, "retry-after")) : undefined;
    return new RateLimitError(service, retry, `rate limited by ${service}: ${message}`);
  }
  return err instanceof Error ? err : new Error(message);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
