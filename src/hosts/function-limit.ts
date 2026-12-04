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
