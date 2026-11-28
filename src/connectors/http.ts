// Small fetch wrapper for connector REST calls: JSON in and out, and status mapping
// (401/403 → AuthError, 429 → RateLimitError with Retry-After).
import { AuthError, RateLimitError, TimeoutError } from "../errors.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_TIMEOUT_MS = 30_000;

/** fetch with a deadline covering the response and its body; an expired one throws TimeoutError. */
export function timedFetch(f: FetchLike, timeoutMs: number, service: string): FetchLike {
  return async (input, init = {}) => {
    const timer = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timer]) : timer;
    try {
      const res = await f(input, { ...init, signal });
      // Read the body under the same deadline.
      const body = await res.arrayBuffer();
      return new Response(body.byteLength > 0 ? body : null, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (err) {
      if (timer.aborted) throw new TimeoutError(`${service} timed out after ${timeoutMs} ms`);
      throw err;
    }
  };
}

export interface HttpResult<T> {
  status: number;
  headers: Headers;
  body: T;
}

export class HttpError extends Error {
  readonly status: number;
  readonly service: string;
  constructor(service: string, status: number, message: string) {
    super(`${service} ${status}: ${message}`);
    this.name = "HttpError";
    this.status = status;
    this.service = service;
  }
}

export async function requestJson<T = unknown>(
  service: string,
  url: string,
  init: RequestInit & { fetch?: FetchLike; authStatuses?: number[]; timeoutMs?: number } = {},
): Promise<HttpResult<T>> {
  const { fetch: f = fetch, authStatuses = [401, 403], timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = init;
  const res = await timedFetch(f, timeoutMs, service)(url, rest);
  const text = await res.text();
  let body: unknown = text;
  if (text && (res.headers.get("content-type") ?? "").includes("json")) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (authStatuses.includes(res.status)) throw new AuthError(service, res.status, `auth ${service}: ${res.status} ${trim(text)}`);
  if (res.status === 429) {
    const retry = Number(res.headers.get("retry-after"));
    throw new RateLimitError(service, Number.isFinite(retry) && retry > 0 ? retry : undefined);
  }
  if (!res.ok) throw new HttpError(service, res.status, trim(text));
  return { status: res.status, headers: res.headers, body: body as T };
}

function trim(s: string): string {
  return s.length > 300 ? `${s.slice(0, 300)}...` : s;
}
