// How long the host lets one function invocation run, where it stops it outright. The run's
// end (bug reports, then its final write) must fit inside this, not only inside Quiver's lock.
import type { ArtemisConfig } from "../config.ts";
import { vercelFunctionLimitSec } from "./vercel/limits.ts";

/** Netlify background functions stop at 15 minutes. */
const NETLIFY_BACKGROUND_SEC = 900;

/** The host's function limit in seconds, or undefined where nothing stops the process (local, Railway). */
export function hostFunctionLimitSec(config: ArtemisConfig): number | undefined {
  if (config.host === "vercel") return vercelFunctionLimitSec(config.vercel.plan);
  if (config.host === "netlify") return NETLIFY_BACKGROUND_SEC;
  return undefined;
}
