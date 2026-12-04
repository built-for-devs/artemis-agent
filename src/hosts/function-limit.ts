// How long the host lets one function invocation run, where it stops it outright. The run's
// end (bug reports, then its final write) must fit inside this, not only inside Quiver's lock.
import type { ArtemisConfig } from "../config.ts";
import { COMPLETE_ATTEMPTS, DEFAULT_CALL_TIMEOUT_MS } from "../carryout/budget.ts";
import { PLAN_NAMES, vercelFunctionLimitSec } from "./vercel/limits.ts";

/** Netlify background functions stop at 15 minutes. */
const NETLIFY_BACKGROUND_SEC = 900;

/**
 * Seconds a hosted run keeps clear of the host's limit. The platform kills the function at the
 * limit with no warning, so the run stops its work this long before it: enough for the bug
 * flush (which keeps its own last 30 s), run_finished, and the saves that follow a stop.
 */
export const HOST_RESERVE_SEC = 40;

/** Time a hosted run keeps for its last write (run_finished) when it does optional end-of-run work first. */
export const FINAL_WRITE_SEC = 10;

/** A small margin before the kill: no Quiver wait or last write is planned to end inside it. */
export const KILL_MARGIN_SEC = 2;

/**
 * Time carry-out needs after a rerun to record it: complete_decision is tried three times, each
 * with the per-call timeout. A job whose timeoutSec plus this is past the limit less the reserve
 * can never be rerun from carry-out.
 */
export const COMPLETION_SEC = (COMPLETE_ATTEMPTS * DEFAULT_CALL_TIMEOUT_MS) / 1000;

export interface HostLimit {
  /** The function limit in seconds. */
  sec: number;
  /** The host and plan as a client reads them, e.g. "Vercel Hobby". */
  label: string;
  /** Whether the client can lift the limit by changing plan (Vercel), not only by lowering the work. */
  canRaise: boolean;
}

/** The host's function limit, or undefined where nothing stops the process (local, Railway). */
export function hostFunctionLimit(config: ArtemisConfig): HostLimit | undefined {
  if (config.host === "vercel") return { sec: vercelFunctionLimitSec(config.vercel.plan), label: `Vercel ${PLAN_NAMES[config.vercel.plan]}`, canRaise: true };
  if (config.host === "netlify") return { sec: NETLIFY_BACKGROUND_SEC, label: "Netlify", canRaise: false };
  return undefined;
}

/** The host's function limit in seconds, or undefined where nothing stops the process (local, Railway). */
export function hostFunctionLimitSec(config: ArtemisConfig): number | undefined {
  return hostFunctionLimit(config)?.sec;
}

/** The ARTEMIS_VERCEL_PLAN hint, for a team that is on Hobby by default but may be on Pro. */
export function planHint(config: ArtemisConfig): string {
  return config.host === "vercel" && config.vercel.plan === "hobby" ? ", or set ARTEMIS_VERCEL_PLAN=pro if the team is on Pro or Enterprise" : "";
}

/**
 * The longest timeoutSec a scheduled hosted run can have and still be stopped cleanly: the limit
 * less the agent's reserve. doctor and `schedule install` warn above it and fail above the limit.
 */
export function recommendedTimeoutSec(host: HostLimit): number {
  return host.sec - HOST_RESERVE_SEC;
}

/**
 * The longest timeoutSec for which a carry-out rerun is sure to have time to record itself: the
 * limit less the reserve and the completion's tries. A rerun is attempted whenever its timeoutSec
 * fits the time left, so a longer job still reruns when a cycle has room, but is not sure to.
 */
export function rerunTimeoutSec(host: HostLimit): number {
  return host.sec - HOST_RESERVE_SEC - COMPLETION_SEC;
}

/** True when the timeout is inside the host's limit but past what the agent can finish cleanly. */
export function inReserveBand(timeoutSec: number, host: HostLimit): boolean {
  return timeoutSec > recommendedTimeoutSec(host) && timeoutSec <= host.sec;
}

/** True when a carry-out rerun of the job is not sure to have time to record itself. */
export function inRerunBand(timeoutSec: number, host: HostLimit): boolean {
  return timeoutSec > rerunTimeoutSec(host);
}

/** What to tell a client about a hosted job whose timeoutSec is inside the host's limit but in the reserve band. */
export function reserveWarning(config: ArtemisConfig, job: { name: string; timeoutSec: number }, host: HostLimit): string {
  const stop = recommendedTimeoutSec(host);
  return `${job.name} may run ${job.timeoutSec} s, but ${host.label} stops functions at ${host.sec} s. The agent stops a run ${HOST_RESERVE_SEC} s before that to finish cleanly, so a run still going at ${stop} s ends early with a note instead of finishing its work. Set the job's timeoutSec to ${stop} or less${planHint(config)}.`;
}

/** What to tell a client about a hosted job whose timeoutSec is above the host's limit. */
export function overLimitMessage(config: ArtemisConfig, job: { name: string; timeoutSec: number }, host: HostLimit): string {
  return `${job.name} may run ${job.timeoutSec} s, but ${host.label} stops functions at ${host.sec} s, so a long run is cut off. Set the job's timeoutSec to ${recommendedTimeoutSec(host)} or less${planHint(config)}.`;
}

/** What to tell a client about a hosted job whose carry-out reruns are not sure to fit. Its own line, apart from scheduled runs. */
export function rerunsNote(job: { name: string; timeoutSec: number }, host: HostLimit): string {
  const max = rerunTimeoutSec(host);
  const room = recommendedTimeoutSec(host);
  const tail = job.timeoutSec > room ? `no cycle has ${job.timeoutSec} s free, so its reruns will stay answered with a note` : `a rerun runs only when the cycle has ${job.timeoutSec} s free, otherwise its decision stays answered with a note`;
  return `Reruns from carry-out need timeoutSec \u2264 ${max} to be sure of time to record them. ${job.name} (${job.timeoutSec} s): ${tail}.`;
}
