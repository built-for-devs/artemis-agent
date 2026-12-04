// doctor's host checks: local scheduler tooling (local host only), CRON_SECRET strength, and
// hosted job timeouts against the host's function limit.
import { carryoutEveryMinutes, carryoutTimeoutSec, LOCK_GRACE_SEC } from "../carryout/interval.ts";
import type { ArtemisConfig } from "../config.ts";
import { isPlaceholderSecret } from "../hosts/vercel/cron-secret.ts";
import { HOST_RESERVE_SEC, hostFunctionLimit } from "../hosts/function-limit.ts";
import { PLAN_NAMES } from "../hosts/vercel/limits.ts";
import type { JobDefinition } from "../job.ts";
import type { CheckSink } from "./doctor-checks.ts";

export const CRON_SECRET_MIN = 32;

export function checkHostTooling(add: CheckSink, config: ArtemisConfig, which: (bin: string) => boolean, platform: NodeJS.Platform = process.platform): void {
  switch (config.host) {
    case "vercel":
      add("host", "scheduler", "ok", "host vercel: Vercel runs the schedules, so no local scheduler is needed");
      return;
    case "railway":
      add("host", "scheduler", "ok", "host railway: the agent's own server runs the schedules");
      return;
    case "netlify":
      if (which("netlify")) add("host", "netlify found", "ok", "on PATH");
      else add("host", "netlify found", "warn", "The netlify CLI isn't on PATH. It's only needed to deploy from this machine; Git deploys work without it.");
      return;
    case "local": {
      const tool = platform === "darwin" ? "launchctl" : "crontab";
      if (which(tool)) add("host", `${tool} found`, "ok", "on PATH");
      else add("host", `${tool} found`, "warn", `${tool} isn't on PATH. It's only needed for local schedules (schedule install with host local). Jobs still run by hand, and on Vercel set ARTEMIS_HOST=vercel.`);
    }
  }
}

/** On Vercel (or wherever CRON_SECRET is set): set to a real value, 32+ characters. The value is never printed. */
export function checkCronSecret(add: CheckSink, config: ArtemisConfig, env: NodeJS.ProcessEnv): void {
  const value = env["CRON_SECRET"];
  const onVercel = config.host === "vercel";
  if (!onVercel && value === undefined) return;
  if (value === undefined) {
    add("vercel", "CRON_SECRET", "warn", `Not set here, so doctor can't check it. Make sure the Vercel project has CRON_SECRET with ${CRON_SECRET_MIN}+ characters (openssl rand -hex 32), or every scheduled call is refused.`);
    return;
  }
  if (isPlaceholderSecret(value)) {
    const level = onVercel ? "fail" : "warn";
    // The value is never printed, not even a placeholder: it may still be what the route accepts.
    add("vercel", "CRON_SECRET", level, `CRON_SECRET is ${value.trim() === "" ? "empty" : "a placeholder"}, not a secret, and scheduled calls are refused. Make one with openssl rand -hex 32, set it here, and update it in the Vercel project, then redeploy.`);
    return;
  }
  if (value.length < CRON_SECRET_MIN) {
    add("vercel", "CRON_SECRET", "warn", `Only ${value.length} characters, so it's easy to guess. Use ${CRON_SECRET_MIN} or more (openssl rand -hex 32): update it in the Vercel project, then redeploy.`);
    return;
  }
  add("vercel", "CRON_SECRET", "ok", `set (${value.length} chars)`);
}

/**
 * Where the host stops a function outright (Vercel, Netlify), a hosted job's timeout against that
 * limit. Above the limit the platform cuts the run off (fail). Between the limit less the
 * agent's reserve and the limit, the agent stops the run itself, early and with a note (warn).
 */
export function checkHostedTimeouts(add: CheckSink, config: ArtemisConfig, jobs: readonly JobDefinition[]): void {
  const host = hostFunctionLimit(config);
  if (!host) return;
  const section = config.host;
  const safe = host.sec - HOST_RESERVE_SEC;
  const hobby = config.host === "vercel" && config.vercel.plan === "hobby";
  const proHint = hobby ? ", or set ARTEMIS_VERCEL_PLAN=pro if the team is on Pro or Enterprise" : "";
  let flagged = 0;
  for (const job of jobs.filter((j) => j.hosted)) {
    if (job.timeoutSec > host.sec) {
      flagged += 1;
      add(section, "job timeouts", "fail", `${job.name} may run ${job.timeoutSec} s, but ${host.label} stops functions at ${host.sec} s, so a long run is cut off. Set the job's timeoutSec to ${safe} or less${proHint}.`);
    } else if (job.timeoutSec > safe) {
      flagged += 1;
      add(
        section,
        "job timeouts",
        "warn",
        `${job.name} may run ${job.timeoutSec} s, but ${host.label} stops functions at ${host.sec} s and the agent keeps ${HOST_RESERVE_SEC} s to finish cleanly. A slow run will stop early with a note instead of finishing its work. Set the job's timeoutSec to ${safe} or less${proHint}.`,
      );
    }
  }
  if (flagged === 0) add(section, "job timeouts", "ok", `every hosted job finishes inside ${host.label}'s ${host.sec} s limit, with ${HOST_RESERVE_SEC} s to spare`);
}

/** Carry-out's interval against its lock: the lock must be gone before the next cycle starts. */
export function checkCarryoutInterval(add: CheckSink, config: ArtemisConfig): void {
  const from = config.carryout.clampedFrom;
  if (from !== undefined) {
    add("carryout", "carry-out interval", "warn", `carryout.everyMinutes is ${from}, below the minimum of 11; using 11 (every ${carryoutEveryMinutes(config)} min) so a cycle's lock is gone before the next one starts. Set it to 11 or more.`);
    return;
  }
  const every = carryoutEveryMinutes(config);
  const timeout = carryoutTimeoutSec(config);
  const lock = timeout + LOCK_GRACE_SEC;
  const gap = every * 60 - lock;
  const set = every === config.carryout.everyMinutes ? "" : ` (carryout.everyMinutes ${config.carryout.everyMinutes}, rounded up to an even cron interval${config.host === "vercel" ? ` and Vercel ${PLAN_NAMES[config.vercel.plan]}'s limit` : ""})`;
  if (gap > 0) add("carryout", "carry-out interval", "ok", `every ${every} min${set}: a cycle runs up to ${timeout} s and its lock (${lock} s) ends ${gap} s before the next`);
  else add("carryout", "carry-out interval", "warn", `every ${every} min${set}: a cycle's lock (${lock} s) is still held when the next starts, so that cycle is refused. Set carryout.everyMinutes to 11 or more.`);
}
