// 429 handling for carry-out: wait one minute, then five, then stop.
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

export async function withBackoff<T>(fn: () => Promise<T>, opts: { sleep: Sleep; delays?: readonly number[]; onWait?: (ms: number, attempt: number) => void }): Promise<T> {
  const delays = opts.delays ?? BACKOFF_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof RateLimitError)) throw err;
      const delay = delays[attempt];
      if (delay === undefined) throw new RateLimitStop(err.service);
      opts.onWait?.(delay, attempt + 1);
      await opts.sleep(delay);
    }
  }
}
