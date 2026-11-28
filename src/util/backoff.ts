// 429 handling shared by carry-out, the gateway and the Quiver client: wait one minute, then
// five, then stop. A Retry-After longer than the scheduled wait is honoured.
import { RateLimitError } from "../errors.ts";

export const BACKOFF_MS: readonly number[] = Object.freeze([60_000, 300_000]);

export class RateLimitStop extends Error {
  readonly service: string;
  constructor(service: string) {
    super(`${service} still rate limited after backing off 1 and 5 minutes`);
    this.name = "RateLimitStop";
    this.service = service;
  }
}

export type Sleep = (ms: number) => Promise<void>;

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface BackoffOptions {
  sleep: Sleep;
  delays?: readonly number[];
  onWait?: (ms: number, attempt: number) => void;
  /** False when a wait of ms would leave too little time before a deadline: stop instead. */
  canWait?: (ms: number) => boolean;
}

/** The wait before the next attempt: the schedule's, or Retry-After when that is longer. */
export function waitFor(scheduled: number, err: RateLimitError): number {
  const retryAfterMs = err.retryAfterSec !== undefined ? err.retryAfterSec * 1000 : 0;
  return Math.max(scheduled, retryAfterMs);
}

export async function withBackoff<T>(fn: () => Promise<T>, opts: BackoffOptions): Promise<T> {
  const delays = opts.delays ?? BACKOFF_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof RateLimitError)) throw err;
      const scheduled = delays[attempt];
      if (scheduled === undefined) throw new RateLimitStop(err.service);
      const delay = waitFor(scheduled, err);
      if (opts.canWait && !opts.canWait(delay)) throw new RateLimitStop(err.service);
      opts.onWait?.(delay, attempt + 1);
      await opts.sleep(delay);
    }
  }
}
