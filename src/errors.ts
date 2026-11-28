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
  if (status === 429) return new RateLimitError(service, undefined, `rate limited by ${service}: ${message}`);
  return err instanceof Error ? err : new Error(message);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
