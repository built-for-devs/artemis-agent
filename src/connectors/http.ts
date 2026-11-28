// Small fetch wrapper for connector REST calls: JSON in and out, and status mapping
// (401/403 → AuthError, 429 → RateLimitError with Retry-After).
import { AuthError, RateLimitError } from "../errors.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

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
  init: RequestInit & { fetch?: FetchLike; authStatuses?: number[] } = {},
): Promise<HttpResult<T>> {
  const { fetch: f = fetch, authStatuses = [401, 403], ...rest } = init;
  const res = await f(url, rest);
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
