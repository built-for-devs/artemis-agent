// How often carry-out runs and how long one cycle may take. A cycle's lock is its timeout plus
// Quiver's five-minute grace, and must end before the next cycle starts, so a cycle that died
// never blocks the one after it. Config rejects intervals under 11 minutes for that reason.
import type { ArtemisConfig } from "../config.ts";
import { vercelFunctionLimitSec, vercelMinIntervalMinutes } from "../hosts/vercel/limits.ts";

/** Quiver holds a runner run's lock this long past its timeout. */
export const LOCK_GRACE_SEC = 300;
/** Slack between one cycle's lock running out and the next cycle starting. */
const CYCLE_SLACK_SEC = 60;
/** The least a cycle can do useful work in (Vercel Hobby's limit). */
const MIN_CARRYOUT_SEC = 300;

/**
 * Intervals a five-field cron can run at even gaps: divisors of an hour, or whole hours that
 * divide a day. Anything else (11, 50, 90 minutes) has an uneven gap or no valid cron.
 */
export const EVEN_INTERVALS: readonly number[] = Object.freeze([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440]);

/** The next even interval at or above `minutes`. */
export function evenIntervalAtLeast(minutes: number): number {
  return EVEN_INTERVALS.find((m) => m >= minutes) ?? 1440;
}

/**
 * The interval carry-out actually runs at: carryout.everyMinutes rounded up to an even cron
 * interval (so `*\/11` never leaves a short gap at the top of the hour), and on Vercel no more
 * often than the plan allows.
 */
export function carryoutEveryMinutes(config: ArtemisConfig): number {
  const floor = config.host === "vercel" ? vercelMinIntervalMinutes(config.vercel.plan) : 1;
  return evenIntervalAtLeast(Math.max(config.carryout.everyMinutes, floor));
}

/** The cycle's time budget: what the host allows one invocation, short enough that its lock ends first. */
export function carryoutTimeoutSec(config: ArtemisConfig): number {
  // Netlify background functions stop at 15 minutes; local and Railway use the same budget.
  const host = config.host === "vercel" ? vercelFunctionLimitSec(config.vercel.plan) : 900;
  const cycle = carryoutEveryMinutes(config) * 60 - LOCK_GRACE_SEC - CYCLE_SLACK_SEC;
  return Math.min(host, Math.max(MIN_CARRYOUT_SEC, cycle));
}
