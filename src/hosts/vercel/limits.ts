// Vercel plan limits the agent plans around. Enterprise is treated as Pro: it allows at least
// Pro's function length and schedule frequency.
// Functions: https://vercel.com/docs/functions/limitations#max-duration
// Schedules: https://vercel.com/docs/schedules (Hobby: every 15 minutes at most, 15-minute jitter)
export type VercelPlan = "hobby" | "pro" | "enterprise";

export const PLAN_NAMES: Readonly<Record<VercelPlan, string>> = Object.freeze({ hobby: "Hobby", pro: "Pro", enterprise: "Enterprise" });

/** The longest a function may run on the plan, in seconds (the maxDuration install writes). */
export function vercelFunctionLimitSec(plan: VercelPlan): number {
  return plan === "hobby" ? 300 : 800;
}

/** The shortest gap between two runs of one schedule, in minutes. */
export function vercelMinIntervalMinutes(plan: VercelPlan): number {
  return plan === "hobby" ? 15 : 1;
}
