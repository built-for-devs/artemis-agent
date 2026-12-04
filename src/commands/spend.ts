// Spend by job with tokens, for `artemis report`: today, the last 7 days and this month.
// Cost comes from Quiver's spend (the record). Tokens come from each run's `usage` in
// list_runs; a run Quiver holds no usage for (an older Quiver, or a run from before usage
// was sent) is read from its local run log when this machine has one.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeUsage, parseUsage, summarizeUsage, usageCallsFromLog, type UsageEntry } from "../gateway/usage.ts";
import type { QuiverClient, SpendPeriod } from "../quiver/client.ts";
import { SAFE_SEGMENT } from "../telemetry/index.ts";

export const REPORT_PERIODS: readonly SpendPeriod[] = Object.freeze(["today", "7d", "month"]);

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface JobSpend {
  job: string;
  costUsd: number;
  runs: number;
  /** Summed from the runs whose usage was found; null when none was. */
  tokens: TokenTotals | null;
  /** Runs in the period with no usage in Quiver or a local log. */
  runsWithoutUsage: number;
}

export interface PeriodSpend {
  period: SpendPeriod;
  totalUsd: number;
  jobs: JobSpend[];
  /** list_runs was cut off inside the period, so run counts and tokens miss older runs. */
  partial: boolean;
}

/** list_runs' largest page; Quiver has no cursor past it. */
export const RUNS_PAGE = 200;

/** Quiver's windows (UTC): today from midnight, 7d from midnight six days back, month from the 1st. */
export function periodStart(period: SpendPeriod, now: Date): Date {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (period === "today") return new Date(day);
  if (period === "7d") return new Date(day - 6 * 86_400_000);
  if (period === "30d") return new Date(day - 29 * 86_400_000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export function tokenTotals(usage: readonly UsageEntry[]): TokenTotals {
  return usage.reduce(
    (t, e) => ({
      input: t.input + e.input_tokens,
      output: t.output + e.output_tokens,
      cacheRead: t.cacheRead + (e.cache_read_tokens ?? 0),
      cacheWrite: t.cacheWrite + (e.cache_write_tokens ?? 0),
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
}

/** A run's usage from its local log, or null when this machine has none. */
export function usageFromLocalLog(logsDir: string | undefined, job: string, runId: string): UsageEntry[] | null {
  if (!logsDir || !SAFE_SEGMENT.test(job) || !SAFE_SEGMENT.test(runId)) return null;
  const path = join(logsDir, job, `${runId}.jsonl`);
  if (!existsSync(path)) return null;
  try {
    return summarizeUsage(usageCallsFromLog(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/** Every local run log's model calls since a time, by job: the fallback when Quiver lists no runs. */
export function localUsageSince(logsDir: string | undefined, since: Date): Map<string, { usage: UsageEntry[]; runs: number; costUsd: number }> {
  const out = new Map<string, { usage: UsageEntry[]; runs: number; costUsd: number }>();
  if (!logsDir || !existsSync(logsDir)) return out;
  for (const job of readdirSync(logsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    for (const file of readdirSync(join(logsDir, job)).filter((f) => f.endsWith(".jsonl"))) {
      let text: string;
      try {
        text = readFileSync(join(logsDir, job, file), "utf8");
      } catch {
        continue;
      }
      const calls = text
        .split("\n")
        .filter((l) => {
          const ts = /"ts":"([^"]+)"/.exec(l)?.[1];
          return ts !== undefined && Date.parse(ts) >= since.getTime();
        })
        .join("\n");
      const usage = summarizeUsage(usageCallsFromLog(calls));
      if (usage.length === 0) continue;
      const prev = out.get(job) ?? { usage: [], runs: 0, costUsd: 0 };
      const merged = mergeUsage([prev.usage, usage]);
      out.set(job, { usage: merged, runs: prev.runs + 1, costUsd: merged.reduce((s, e) => s + e.cost_usd, 0) });
    }
  }
  return out;
}

function runUsage(run: Record<string, unknown>, logsDir: string | undefined): UsageEntry[] | null {
  const summary = run["summary"] as Record<string, unknown> | null | undefined;
  return parseUsage(run["usage"]) ?? parseUsage(summary?.["usage"]) ?? usageFromLocalLog(logsDir, String(run["job"] ?? ""), String(run["id"] ?? ""));
}

function jobsFromRuns(runs: Record<string, unknown>[], since: Date, logsDir: string | undefined): Map<string, { usage: UsageEntry[][]; runs: number; missing: number; costUsd: number }> {
  const by = new Map<string, { usage: UsageEntry[][]; runs: number; missing: number; costUsd: number }>();
  for (const r of runs) {
    const started = Date.parse(String(r["started_at"] ?? ""));
    if (!(started >= since.getTime())) continue;
    const job = String(r["job"] ?? "unknown");
    const prev = by.get(job) ?? { usage: [], runs: 0, missing: 0, costUsd: 0 };
    const usage = runUsage(r, logsDir);
    by.set(job, {
      usage: usage ? [...prev.usage, usage] : prev.usage,
      runs: prev.runs + 1,
      missing: prev.missing + (usage ? 0 : 1),
      costUsd: prev.costUsd + (Number(r["cost_usd"] ?? r["cost"] ?? 0) || 0),
    });
  }
  return by;
}

/** Spend by job with tokens for one period. */
export async function periodSpend(quiver: QuiverClient, period: SpendPeriod, runs: Record<string, unknown>[] | null, opts: { logsDir?: string; now: Date }): Promise<PeriodSpend> {
  const detail = await quiver.spendDetail(period);
  const since = detail.since && !Number.isNaN(Date.parse(detail.since)) ? new Date(detail.since) : periodStart(period, opts.now);
  const quiverCost = new Map(detail.byJob.map((j) => [j.job, j]));
  const jobs: JobSpend[] = [];
  if (runs) {
    const fromRuns = jobsFromRuns(runs, since, opts.logsDir);
    for (const name of new Set([...quiverCost.keys(), ...fromRuns.keys()])) {
      const r = fromRuns.get(name);
      const q = quiverCost.get(name);
      const usage = r && r.usage.length > 0 ? mergeUsage(r.usage) : null;
      jobs.push({ job: name, costUsd: q?.costUsd ?? r?.costUsd ?? 0, runs: q?.runs ?? r?.runs ?? 0, tokens: usage ? tokenTotals(usage) : null, runsWithoutUsage: r?.missing ?? q?.runs ?? 0 });
    }
  } else {
    // Quiver listed no runs: tokens from this machine's run logs only.
    const local = localUsageSince(opts.logsDir, since);
    for (const name of new Set([...quiverCost.keys(), ...local.keys()])) {
      const l = local.get(name);
      const q = quiverCost.get(name);
      jobs.push({ job: name, costUsd: q?.costUsd ?? l?.costUsd ?? 0, runs: q?.runs ?? l?.runs ?? 0, tokens: l ? tokenTotals(l.usage) : null, runsWithoutUsage: l ? 0 : (q?.runs ?? 0) });
    }
  }
  jobs.sort((a, b) => b.costUsd - a.costUsd || a.job.localeCompare(b.job));
  return { period, totalUsd: detail.totalUsd, jobs, partial: runs !== null && cutOffInside(runs, since) };
}

/** A full page whose oldest run is still inside the period: older runs in it weren't listed. */
function cutOffInside(runs: Record<string, unknown>[], since: Date): boolean {
  if (runs.length < RUNS_PAGE) return false;
  const oldest = Math.min(...runs.map((r) => Date.parse(String(r["started_at"] ?? ""))).filter((t) => !Number.isNaN(t)));
  return oldest >= since.getTime();
}

export async function spendByJob(quiver: QuiverClient, opts: { logsDir?: string; now?: Date } = {}): Promise<PeriodSpend[]> {
  const now = opts.now ?? new Date();
  const runs = await quiver.listRuns({ limit: RUNS_PAGE }).catch(() => null);
  const out: PeriodSpend[] = [];
  for (const period of REPORT_PERIODS) out.push(await periodSpend(quiver, period, runs, { ...(opts.logsDir ? { logsDir: opts.logsDir } : {}), now }));
  return out;
}

const PERIOD_NAMES: Record<SpendPeriod, string> = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days", month: "This month" };
const n = (v: number): string => v.toLocaleString("en-US");

export function formatTokens(t: TokenTotals | null): string {
  if (!t) return "tokens unknown";
  const cache = [t.cacheRead ? `${n(t.cacheRead)} cache read` : "", t.cacheWrite ? `${n(t.cacheWrite)} cache write` : ""].filter(Boolean).join(", ");
  return `${n(t.input)} in / ${n(t.output)} out${cache ? ` (${cache})` : ""}`;
}

export function formatSpendByJob(periods: readonly PeriodSpend[]): string[] {
  const lines = ["Spend by job:"];
  for (const p of periods) {
    lines.push(`  ${PERIOD_NAMES[p.period]}: $${p.totalUsd.toFixed(2)}${p.partial ? ` (partial: only the latest ${RUNS_PAGE} runs were listed)` : ""}`);
    if (p.jobs.length === 0) lines.push("    no runs");
    for (const j of p.jobs) {
      const gap = j.tokens && j.runsWithoutUsage > 0 ? ` (${j.runsWithoutUsage} run${j.runsWithoutUsage === 1 ? "" : "s"} without token counts)` : "";
      lines.push(`    ${j.job.padEnd(24)} ${String(j.runs).padStart(3)} run${j.runs === 1 ? " " : "s"}  $${j.costUsd.toFixed(2).padStart(7)}  ${formatTokens(j.tokens)}${gap}`);
    }
  }
  return lines;
}
