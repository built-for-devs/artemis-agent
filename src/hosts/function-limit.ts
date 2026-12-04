// How long the host lets one function invocation run, where it stops it outright. The run's
// end (bug reports, then its final write) must fit inside this, not only inside Quiver's lock.
import type { ArtemisConfig } from "../config.ts";
import { PLAN_NAMES, vercelFunctionLimitSec } from "./vercel/limits.ts";

/** Netlify background functions stop at 15 minutes. */
const NETLIFY_BACKGROUND_SEC = 900;

/**
 * Seconds a hosted run keeps clear of the host's limit. The platform kills the function at the
 * limit with no warning, so the run stops its work this long before it: enough for the bug
 * flush (which keeps its own last 30 s), run_finished, and the saves that follow a stop.
 */
export const HOST_RESERVE_SEC = 40;

export interface HostLimit {
  /** The function limit in seconds. */
  sec: number;
  /** The host and plan as a client reads them, e.g. "Vercel Hobby". */
  label: string;
}

/** The host's function limit, or undefined where nothing stops the process (local, Railway). */
export function hostFunctionLimit(config: ArtemisConfig): HostLimit | undefined {
  if (config.host === "vercel") return { sec: vercelFunctionLimitSec(config.vercel.plan), label: `Vercel ${PLAN_NAMES[config.vercel.plan]}` };
  if (config.host === "netlify") return { sec: NETLIFY_BACKGROUND_SEC, label: "Netlify" };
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
 * What to tell a client about a hosted job whose timeoutSec is inside the host's limit but
 * within the reserve of it (doctor and `schedule install` say the same thing).
 */
export function reserveWarning(config: ArtemisConfig, job: { name: string; timeoutSec: number }, host: HostLimit): string {
  return `${job.name} may run ${job.timeoutSec} s, but ${host.label} stops functions at ${host.sec} s and the agent keeps ${HOST_RESERVE_SEC} s to finish cleanly. A slow run will stop early with a note instead of finishing its work. Set the job's timeoutSec to ${host.sec - HOST_RESERVE_SEC} or less${planHint(config)}.`;
}

/** True when the timeout is inside the host's limit but past the limit less the reserve. */
export function inReserveBand(timeoutSec: number, host: HostLimit): boolean {
  return timeoutSec > host.sec - HOST_RESERVE_SEC && timeoutSec <= host.sec;
}
