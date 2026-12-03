// `artemis report-bug [--dry-run] [--run <run_id>]`: the bug report prepared for the last
// failed run, read from the local run logs. --dry-run prints exactly what would be sent and
// sends nothing; without it the report is sent now (report_bug, or a GitHub issue link).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BugReportSchema, type BugReport } from "../bugs/contract.ts";
import { issueRepo, newIssueUrl } from "../bugs/fallback.ts";
import type { BugReporter, Prepared } from "../bugs/reporter.ts";
import type { ArtemisConfig } from "../config.ts";
import { errorMessage } from "../errors.ts";
import { SAFE_SEGMENT } from "../telemetry/index.ts";

export interface FoundBugReport {
  path: string;
  runId: string;
  job: string;
  ts: string;
  /** What happened when the run reported it, or "none" for a failed run with no report. */
  outcome: string;
  report?: BugReport;
  /** The leak-scan rule, when the report was blocked. */
  rule?: string;
  issueUrl?: string;
  decisionId?: string;
}

const FAILURE_EVENTS = new Set(["run.failed", "run.start_failed", "carryout.start_failed", "carryout.spend_unavailable", "bug.report", "bug.blocked"]);

function records(path: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // A partial last line from a run still writing.
    }
  }
  return out;
}

function runLogs(dir: string, runId?: string): string[] {
  if (!existsSync(dir)) return [];
  const files: { path: string; mtime: number }[] = [];
  for (const job of readdirSync(dir)) {
    const jobDir = join(dir, job);
    if (!statSync(jobDir).isDirectory()) continue;
    for (const file of readdirSync(jobDir)) {
      if (!file.endsWith(".jsonl") || (runId && file !== `${runId}.jsonl`)) continue;
      const path = join(jobDir, file);
      files.push({ path, mtime: statSync(path).mtimeMs });
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime).map((f) => f.path);
}

/** The newest failed run's bug report (or the named run's), from the local run logs. Null when there is none. */
export function lastBugReport(dir: string, runId?: string): FoundBugReport | null {
  if (runId && !SAFE_SEGMENT.test(runId)) return null;
  for (const path of runLogs(dir, runId)) {
    const recs = records(path);
    if (!recs.some((r) => FAILURE_EVENTS.has(String(r["event"])))) continue;
    const last = [...recs].reverse().find((r) => r["event"] === "bug.report" || r["event"] === "bug.blocked");
    const base = { path, runId: String(recs.at(-1)?.["run_id"] ?? ""), job: String(recs.at(-1)?.["job"] ?? ""), ts: String((last ?? recs.at(-1))?.["ts"] ?? "") };
    if (!last) return { ...base, outcome: "none" };
    if (last["event"] === "bug.blocked") return { ...base, outcome: "blocked", rule: String(last["rule"] ?? "") };
    const parsed = BugReportSchema.safeParse(last["report"]);
    return {
      ...base,
      outcome: String(last["outcome"] ?? ""),
      ...(parsed.success ? { report: parsed.data } : {}),
      ...(typeof last["issue_url"] === "string" ? { issueUrl: last["issue_url"] } : {}),
      ...(typeof last["decision_id"] === "string" ? { decisionId: last["decision_id"] } : {}),
    };
  }
  return null;
}

const OUTCOMES: Record<string, string> = {
  filed: "filed with Quiver's report_bug",
  duplicate: "sent; Quiver already had it",
  disabled: "sent; Quiver has bug reports turned off",
  asked: "raised as a decision in Quiver; a yes sends it",
  drafted: "drafted: Quiver did not serve report_bug",
  seen_recently: "not sent: the same bug was reported in the last 7 days",
  capped: "not sent: bugReports.maxPerDay was reached",
};

/** The dry run: the payload prepare() produced (exactly what a send passes to report_bug), or why it would not be sent. */
export function formatBugPreview(found: FoundBugReport, config: ArtemisConfig, prepared?: Prepared): string {
  const lines = [`Run ${found.runId} (${found.job}), ${found.ts}`];
  if (found.outcome === "none") {
    lines.push("No bug report: the run failed for a normal reason (a refusal, a limit, auth, an outage, a spend cap or the local environment), or bug reports were off.");
    return lines.join("\n");
  }
  if (found.outcome === "blocked") {
    lines.push(`Blocked when the run ended: the leak scan matched "${found.rule}" after redaction, so nothing was sent.`);
    return lines.join("\n");
  }
  if (!found.report) {
    lines.push("The logged report is unreadable.");
    return lines.join("\n");
  }
  lines.push(`When the run ended: ${OUTCOMES[found.outcome] ?? found.outcome}. Mode now: ${config.bugReports.mode}.`);
  if (!prepared) {
    lines.push("Not checked: the report could not be prepared.");
    return lines.join("\n");
  }
  if (!prepared.ok) {
    lines.push(prepared.rule ? `blocked: ${prepared.rule}` : `Not sendable now: ${prepared.reason}.`, "Nothing was sent.");
    return lines.join("\n");
  }
  lines.push("This is the exact report_bug payload, after redaction with Quiver's context and the leak scan:", "", JSON.stringify(prepared.report, null, 2), "");
  lines.push(`Without report_bug in Quiver, this is the issue link for ${issueRepo(prepared.report.area)}:`, newIssueUrl(prepared.report), "");
  lines.push("Nothing was sent. Run artemis report-bug without --dry-run to send it.");
  return lines.join("\n");
}

export type SendResult = { ok: true; outcome: string; resultUrl?: string } | { ok: false; message: string };

/** Sends a logged report now. A failure is a result with a clear message, not an exception. */
export async function sendBugReport(found: FoundBugReport, reporter: BugReporter): Promise<SendResult> {
  if (!found.report) return { ok: false, message: `Run ${found.runId} has no report to send.` };
  try {
    const res = await reporter.send(found.report);
    return { ok: true, outcome: res.outcome, ...(res.resultUrl ? { resultUrl: res.resultUrl } : {}) };
  } catch (err) {
    return { ok: false, message: `Bug report "${found.report.title}" not sent: ${errorMessage(err)}` };
  }
}
