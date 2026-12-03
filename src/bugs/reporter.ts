// Captures bugs during a run and reports them when the run ends. Nothing leaves the machine
// before it is redacted and passes the leak scan. Then, by bugReports.mode:
//   auto  report_bug is called directly
//   ask   a yes_no decision carries the report; carry-out calls report_bug on a yes
//   off   nothing is captured
// A Quiver without report_bug gets a draft instead: the report in the run log and a prefilled
// GitHub new-issue link. The same fingerprint is reported at most once in 7 days, and at most
// bugReports.maxPerDay reports go out a day.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtemisConfig } from "../config.ts";
import { errorMessage } from "../errors.ts";
import { packageRoot, PACKAGE_NAME } from "../paths.ts";
import type { QuiverClient, ToolErrorEvent } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { classify, type BugDraft, type BugEvent } from "./classify.ts";
import { BugReportResultSchema, BugReportSchema, DETAILS_MAX, ERROR_MAX, REPORT_BUG_SKILL, REPORT_BUG_TOOL, TITLE_MAX, TITLE_MIN, type BugReport } from "./contract.ts";
import { newIssueUrl } from "./fallback.ts";
import { fingerprintOf } from "./fingerprint.ts";
import { createRedaction, namesFrom, type Redaction } from "./redact.ts";
import { admit, defaultBugStore, remember, type BugStore } from "./store.ts";

export const REPORT_QUESTION = "Report this bug to Built for Devs?";

export type BugOutcomeKind = "filed" | "duplicate" | "disabled" | "asked" | "drafted" | "blocked" | "seen_recently" | "capped";

export interface BugOutcome {
  fingerprint: string;
  outcome: BugOutcomeKind;
  issueUrl?: string;
  decisionId?: string;
  /** The leak-scan rule that blocked the report. */
  rule?: string;
}

/** What tests and hosts may override; the rest comes from the config. */
export interface BugOverrides {
  store?: BugStore;
  /** Where the fallback link is printed (default: stderr). */
  print?: (line: string) => void;
  /** The home folder redacted to ~ (default: the current user's). */
  home?: string;
}

export interface BugReporterOptions extends BugOverrides {
  config: ArtemisConfig;
  /** Absent when Quiver could not be reached (a crash before connecting): reports are drafted. */
  quiver?: QuiverClient | undefined;
  /** The run log to write to; a getter, because the log moves once Quiver issues the run id. */
  log?: () => RunLog | undefined;
  now?: () => Date;
}

let agentVersion: string | undefined | null = null;

/** This package's version, or undefined when it cannot be read (a bundled host). */
export function agentPackageVersion(): string | undefined {
  if (agentVersion !== null) return agentVersion;
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8")) as { name?: string; version?: string };
    agentVersion = pkg.name === PACKAGE_NAME ? pkg.version : undefined;
  } catch {
    agentVersion = undefined;
  }
  return agentVersion;
}

/** Every string in a report, one per line: what the leak scan reads (no JSON escaping in the way). */
function scanText(report: BugReport): string {
  const strings: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") strings.push(v);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(report);
  return strings.join("\n");
}

function clamp(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The report as a decision summary: everything a yes would send, and nothing else. */
export function reportSummary(report: BugReport): string {
  return [
    "A yes sends this report to Built for Devs through Quiver's report_bug. Nothing else is sent.",
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```",
  ].join("\n");
}

export class BugReporter {
  private readonly opts: BugReporterOptions;
  private readonly drafts: BugDraft[] = [];
  private catalogVersion: string | undefined;
  private readonly store: BugStore;
  /** True while the reporter itself calls Quiver; tool errors then are not captured. */
  private busy = false;

  constructor(opts: BugReporterOptions) {
    this.opts = opts;
    this.store = opts.store ?? defaultBugStore(opts.config);
  }

  get mode(): ArtemisConfig["bugReports"]["mode"] {
    return this.opts.config.bugReports.mode;
  }

  setCatalogVersion(version: string | undefined): void {
    if (version) this.catalogVersion = version;
  }

  /** Records an event; it is classified now and reported at flush. Never throws. */
  capture(event: BugEvent): void {
    if (this.mode === "off") return;
    try {
      const draft = classify(event);
      if (draft) this.drafts.push(draft);
    } catch (err) {
      this.log("bug.capture_failed", { error: errorMessage(err) }, "warn");
    }
  }

  /** Captures unexpected Quiver tool errors until the returned function is called. */
  watch(quiver: QuiverClient, ctx: { job?: string | undefined; skill?: string | undefined }): () => void {
    return quiver.onToolError((e: ToolErrorEvent) => this.busy || this.capture({ source: "tool_error", tool: e.tool, message: e.message, via: e.via, job: ctx.job, skill: ctx.skill }));
  }

  /** Reports every captured bug once. Never throws: a reporting failure must not fail the run. */
  async flush(): Promise<BugOutcome[]> {
    const drafts = this.drafts.splice(0);
    if (drafts.length === 0 || this.mode === "off") return [];
    this.busy = true;
    try {
      const { redaction, contextRead } = await this.redaction();
      // Without the context, product names cannot be stripped: keep reports on this machine.
      if (!contextRead) this.log("bug.context_unavailable", { reports: drafts.length }, "warn");
      const served = contextRead && (await this.served());
      const done = new Set<string>();
      const outcomes: BugOutcome[] = [];
      for (const draft of drafts) {
        const report = this.build(draft, redaction);
        if (done.has(report.fingerprint)) continue;
        done.add(report.fingerprint);
        outcomes.push(await this.handle(report, redaction, served));
      }
      return outcomes;
    } catch (err) {
      this.log("bug.flush_failed", { error: errorMessage(err) }, "error");
      return [];
    } finally {
      this.busy = false;
    }
  }

  /**
   * Sends a report a person approved (carry-out of an "ask" decision). It is redacted and
   * scanned again first, since it came back from Quiver. Throws when the scan blocks it.
   */
  async send(raw: BugReport): Promise<{ resultUrl?: string; outcome: BugOutcomeKind }> {
    this.busy = true;
    try {
      return await this.sendNow(raw);
    } finally {
      this.busy = false;
    }
  }

  private async sendNow(raw: BugReport): Promise<{ resultUrl?: string; outcome: BugOutcomeKind }> {
    const { redaction, contextRead } = await this.redaction();
    if (!contextRead) throw new Error("bug report not sent: Quiver's context could not be read, so product names cannot be stripped; it is retried on the next answer");
    const report = BugReportSchema.parse(this.redactReport(raw, redaction));
    const hit = redaction.scan(scanText(report));
    if (hit) {
      this.log("bug.blocked", { fingerprint: report.fingerprint, area: report.area, kind: report.kind, rule: hit.rule }, "error");
      throw new Error(`bug report blocked by the leak scan: ${hit.rule}`);
    }
    if (!(await this.served())) {
      this.draft(report);
      return { outcome: "drafted" };
    }
    const result = BugReportResultSchema.parse(await this.opts.quiver!.call(REPORT_BUG_TOOL, report));
    this.log("bug.report", { outcome: result.status, report, issue_identifier: result.issue_identifier ?? null, issue_url: result.issue_url ?? null });
    return { outcome: result.status, ...(result.issue_url ? { resultUrl: result.issue_url } : {}) };
  }

  private async handle(report: BugReport, redaction: Redaction, served: boolean): Promise<BugOutcome> {
    const fingerprint = report.fingerprint;
    const hit = redaction.scan(scanText(report));
    if (hit) {
      this.log("bug.blocked", { fingerprint, area: report.area, kind: report.kind, rule: hit.rule }, "error");
      return { fingerprint, outcome: "blocked", rule: hit.rule };
    }
    const now = this.now();
    const gate = admit(this.store.read(), fingerprint, now, this.opts.config.bugReports.maxPerDay);
    if (gate !== "ok") {
      this.log("bug.skipped", { fingerprint, reason: gate });
      return { fingerprint, outcome: gate };
    }
    const outcome = await this.dispatch(report, served);
    try {
      this.store.write(remember(this.store.read(), { fingerprint, outcome: outcome.outcome }, now));
    } catch (err) {
      this.log("bug.store_failed", { error: errorMessage(err) }, "warn");
    }
    return outcome;
  }

  private async dispatch(report: BugReport, served: boolean): Promise<BugOutcome> {
    const fingerprint = report.fingerprint;
    const quiver = this.opts.quiver;
    if (served && quiver) {
      try {
        if (this.mode === "ask") {
          const decisionId = await quiver.createDecision({
            type: "yes_no",
            question: REPORT_QUESTION,
            summary: reportSummary(report),
            recommend: "yes",
            reason: "The agent hit what looks like a product bug. The report below has been redacted.",
            action: { skill: REPORT_BUG_SKILL, params: { report } },
            idempotency_key: `bug:${fingerprint}`,
            created_by: REPORT_BUG_SKILL,
          });
          this.log("bug.report", { outcome: "asked", report, decision_id: decisionId });
          return { fingerprint, outcome: "asked", decisionId };
        }
        const result = BugReportResultSchema.parse(await quiver.call(REPORT_BUG_TOOL, report));
        this.log("bug.report", { outcome: result.status, report, issue_identifier: result.issue_identifier ?? null, issue_url: result.issue_url ?? null });
        return { fingerprint, outcome: result.status, ...(result.issue_url ? { issueUrl: result.issue_url } : {}) };
      } catch (err) {
        this.log("bug.send_failed", { fingerprint, error: errorMessage(err) }, "warn");
      }
    }
    return { fingerprint, outcome: "drafted", issueUrl: this.draft(report) };
  }

  /** Writes the report to the run log and prints the prefilled issue link. */
  private draft(report: BugReport): string {
    const issueUrl = newIssueUrl(report);
    this.log("bug.report", { outcome: "drafted", report, issue_url: issueUrl });
    const print = this.opts.print ?? ((line: string) => process.stderr.write(`${line}\n`));
    print(`artemis: drafted a bug report (${report.fingerprint}); Quiver does not serve report_bug. File it here: ${issueUrl}`);
    return issueUrl;
  }

  private build(draft: BugDraft, redaction: Redaction): BugReport {
    const versions = {
      ...(this.catalogVersion ? { quiver_catalog: this.catalogVersion } : {}),
      ...(agentPackageVersion() ? { artemis_agent: agentPackageVersion()! } : {}),
      node: process.version,
    };
    const raw: BugReport = {
      title: draft.title,
      area: draft.area,
      kind: draft.kind,
      ...(draft.tool ? { tool: draft.tool } : {}),
      ...(draft.skill ? { skill: draft.skill } : {}),
      ...(draft.job ? { job: draft.job } : {}),
      error: draft.error || "(no message)",
      ...(draft.details ? { details: draft.details } : {}),
      versions,
      fingerprint: "pending",
    };
    const report = this.redactReport(raw, redaction);
    const fingerprint = fingerprintOf({ area: report.area, kind: report.kind, tool: report.tool, subject: report.skill ?? report.job, error: report.error });
    return BugReportSchema.parse({ ...report, fingerprint });
  }

  /** A new report with every string redacted and cut to report_bug's limits. */
  private redactReport(report: BugReport, redaction: Redaction): BugReport {
    const r = (s: string | undefined, max: number) => (s === undefined ? undefined : clamp(redaction.redact(s), max));
    let title = r(report.title, TITLE_MAX)!.replace(/\s+/g, " ");
    if (title.length < TITLE_MIN) title = `${report.kind}: ${title}`.padEnd(TITLE_MIN, ".");
    const tool = r(report.tool, 200);
    const skill = r(report.skill, 200);
    const job = r(report.job, 200);
    const details = r(report.details, DETAILS_MAX);
    return {
      ...report,
      title,
      ...(tool ? { tool } : {}),
      ...(skill ? { skill } : {}),
      ...(job ? { job } : {}),
      error: r(report.error, ERROR_MAX)!,
      ...(details ? { details } : {}),
    };
  }

  /** The redaction, with names from the config and Quiver's context; contextRead is false when Quiver was there but its context was not. */
  private async redaction(): Promise<{ redaction: Redaction; contextRead: boolean }> {
    let context: Record<string, unknown> = {};
    let contextRead = true;
    if (this.opts.quiver) {
      try {
        context = await this.opts.quiver.getContext();
      } catch (err) {
        contextRead = false;
        this.log("bug.context_failed", { error: errorMessage(err) }, "warn");
      }
    }
    const redaction = createRedaction({ config: this.opts.config, names: namesFrom(this.opts.config, context), ...(this.opts.home ? { home: this.opts.home } : {}) });
    return { redaction, contextRead };
  }

  private async served(): Promise<boolean> {
    if (!this.opts.quiver) return false;
    return (await this.opts.quiver.serverToolNames().catch(() => [] as string[])).includes(REPORT_BUG_TOOL);
  }

  private now(): Date {
    return (this.opts.now ?? (() => new Date()))();
  }

  private log(event: string, fields: Record<string, unknown>, level: "info" | "warn" | "error" = "info"): void {
    this.opts.log?.()?.event(event, fields, level);
  }
}
