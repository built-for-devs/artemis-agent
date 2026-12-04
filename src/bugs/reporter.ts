// Captures bugs during a run and reports them when the run ends. Nothing leaves the machine
// before it is redacted and passes the leak scan, and nothing is sent unless Quiver's context
// was read and gave names to strip. Then, by bugReports.mode:
//   auto  report_bug is called directly, with structured fields only: the error type or class,
//         its code, the tool, skill and job names, the step, the package's own stack frames and
//         the fingerprint; never the message, since quoting cannot be trusted to find echoed content
//   ask   a yes_no decision carries the report (with the full redacted error, for a person to
//         read); carry-out calls report_bug on a yes. When the full report fails the leak scan,
//         the decision still goes up with auto's structured fields only and says the message
//         was withheld
//   off   nothing is captured
// A Quiver without report_bug gets a draft instead: the report in the run log and a prefilled
// GitHub new-issue link. The same fingerprint is reported at most once in 7 days, and at most
// bugReports.maxPerDay reports go out a day.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtemisConfig } from "../config.ts";
import { errorMessage } from "../errors.ts";
import { packageRoot, PACKAGE_NAME } from "../paths.ts";
import type { QuiverClient, ToolErrorEvent } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { classify, firstLine, type BugDraft, type BugEvent } from "./classify.ts";
import { AGENT_VERSION, BugReportResultSchema, BugReportSchema, CATALOG_VERSION, COMMIT, DETAILS_MAX, ERROR_MAX, NODE_VERSION, REPORT_BUG_SKILL, REPORT_BUG_TOOL, TITLE_MAX, TITLE_MIN, type BugReport, type Versions } from "./contract.ts";
import { newIssueUrl } from "./fallback.ts";
import { fingerprintOf, normalizeError } from "./fingerprint.ts";
import { createRedaction, domainsFrom, MAX_REDACT_INPUT, namesFrom, namesFromContext, type Redaction, type RedactionInput } from "./redact.ts";
import { addJob, decisionFor, defaultBugStore, jobsFor, release, reserve, settle, type BugStore } from "./store.ts";

export const REPORT_QUESTION = "Report this bug to Built for Devs?";

/** Said on an ask decision whose report carries structured fields only. */
export const WITHHELD_NOTE = "The full error message was withheld because it may contain private data. This report has only the structured fields: error type and code, tool, skill, job, the agent's own stack frames, versions and fingerprint.";

export type BugOutcomeKind = "filed" | "duplicate" | "disabled" | "asked" | "linked" | "drafted" | "blocked" | "seen_recently" | "capped" | "store_busy";

export interface BugOutcome {
  fingerprint: string;
  outcome: BugOutcomeKind;
  issueUrl?: string;
  decisionId?: string;
  /** The leak-scan rule that blocked the report, or blocked its full message. */
  rule?: string;
  /** True when the privacy check held back the full message and only structured fields went on. */
  withheld?: boolean;
}

/** True when the privacy check held a report back, in full or its message only. */
export function heldBack(outcome: BugOutcome): boolean {
  return outcome.outcome === "blocked" || outcome.withheld === true;
}

/** A report ready to send, or why it cannot be. */
export type Prepared = { ok: true; report: BugReport } | { ok: false; reason: string; rule?: string };

/** What tests and hosts may override; the rest comes from the config. */
export interface BugOverrides {
  store?: BugStore;
  /** Where the fallback link is printed (default: stderr). */
  print?: (line: string) => void;
  /** The home folder redacted to [path] (default: the current user's). */
  home?: string;
  /** Builds the redaction (tests). */
  makeRedaction?: (input: RedactionInput) => Redaction;
  /** How long reporting may take before a run's final write (tests; default BUG_FLUSH_BUDGET_MS). */
  flushBudgetMs?: number;
}

export interface BugReporterOptions extends BugOverrides {
  config: ArtemisConfig;
  /** Absent when Quiver could not be reached (a crash before connecting): reports are drafted. */
  quiver?: QuiverClient | undefined;
  /** The run log to write to; a getter, because the log moves once Quiver issues the run id. */
  log?: () => RunLog | undefined;
  now?: () => Date;
}

interface RedactionState {
  redaction: Redaction;
  /** Why nothing may be sent (context unread or without names); null when sending is allowed. */
  unusable: string | null;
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

function clamp(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Every free-text string in a report, one per line: what the leak scan reads (no JSON escaping
 * in the way). A version that is a bare git commit is left out: the schema has checked it is
 * only hex, and the long-token rule would otherwise flag every catalog commit. Every other
 * version is scanned, since a semver label (1.2.0-acme) is free text.
 */
export function scanText(report: BugReport): string {
  const strings: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") strings.push(v);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk({ ...report, versions: Object.values(report.versions ?? {}).filter((v) => !COMMIT.test(v)) });
  return strings.join("\n");
}

/** The line naming the job that raised a bug decision; later jobs are added as comments. */
const JOBS_LINE = "Jobs affected:";
const ALSO_SEEN = "Also seen in job";

/** The report as a decision summary: everything a yes would send, and nothing else. */
export function reportSummary(report: BugReport, note?: string): string {
  const job = report.job ?? report.skill;
  return [
    "A yes sends this report to Built for Devs through Quiver's report_bug. Nothing else is sent.",
    ...(job ? ["", `${JOBS_LINE} ${job}. Other jobs that hit the same bug are added as comments.`] : []),
    ...(note ? ["", note] : []),
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```",
  ].join("\n");
}

/** A job's key in a bug decision's affected-jobs list: the first 16 hex of its name's SHA-256. */
export function jobKey(job: string): string {
  return createHash("sha256").update(job).digest("hex").slice(0, 16);
}

/**
 * The jobs a bug decision already counts, as keys: the list it was raised with (action.params.jobs),
 * the local store's list, and the agent's own "Also seen" comments (the only record a host
 * without a disk keeps between runs). Never read from the summary a person can edit.
 */
function knownJobs(decision: Record<string, unknown>, stored: readonly string[]): Set<string> {
  const action = decision["action"] as { params?: Record<string, unknown> } | null | undefined;
  const raised = Array.isArray(action?.params?.["jobs"]) ? (action!.params!["jobs"] as unknown[]).filter((j): j is string => typeof j === "string") : [];
  const comments = Array.isArray(decision["comments"]) ? (decision["comments"] as { body?: unknown }[]) : [];
  const commented = comments.flatMap((c) => {
    const m = new RegExp(`^${ALSO_SEEN} (.+?)\\.$`).exec(String(c?.body ?? "").trim());
    return m ? [jobKey(m[1]!)] : [];
  });
  return new Set([...raised, ...stored, ...commented]);
}

/**
 * The versions the agent knows, each kept only when it matches its format and, unless it is a
 * bare commit, passes the leak scan: a label that names the client is dropped, not sent.
 */
function versionsOf(catalog: string | undefined, redaction: Redaction): Versions {
  const agent = agentPackageVersion();
  const ok = (v: string | undefined, format: RegExp): v is string => !!v && format.test(v) && (COMMIT.test(v) || !redaction.scan(v));
  return {
    ...(ok(catalog, CATALOG_VERSION) ? { quiver_catalog: catalog } : {}),
    ...(ok(agent, AGENT_VERSION) ? { artemis_agent: agent } : {}),
    ...(ok(process.version, NODE_VERSION) ? { node: process.version } : {}),
  };
}

/** Structured details: the step, where the call came from, the error type and package frames. */
function structuredDetails(draft: BugDraft): string | undefined {
  const lines = [
    ...(draft.step ? [`Step: ${draft.step}`] : []),
    ...(draft.source ? [`Source: ${draft.source}`] : []),
    ...(draft.errorType ? [`Error type: ${draft.errorType}`] : []),
    ...(draft.code ? [`Code: ${draft.code}`] : []),
    ...(draft.frames && draft.frames.length > 0 ? ["Stack:", ...draft.frames] : []),
  ];
  return lines.length > 0 ? lines.join("\n") : undefined;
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
  async flush(opts: { signal?: AbortSignal } = {}): Promise<BugOutcome[]> {
    const drafts = this.drafts.splice(0);
    if (drafts.length === 0 || this.mode === "off") return [];
    this.busy = true;
    try {
      const state = await this.redaction();
      if (state.unusable) this.log("bug.context_unusable", { reports: drafts.length, reason: state.unusable }, "warn");
      const served = !state.unusable && (await this.served());
      const done = new Set<string>();
      const outcomes: BugOutcome[] = [];
      for (const [i, draft] of drafts.entries()) {
        // Past the run's reporting budget: stop before the next draft (the one in flight finishes).
        if (opts.signal?.aborted) {
          this.log("bug.flush_stopped", { left: drafts.length - i }, "warn");
          break;
        }
        let report: BugReport;
        try {
          report = this.build(draft, state.redaction);
        } catch (err) {
          // One draft that cannot be built does not stop the others.
          this.log("bug.build_failed", { area: draft.area, kind: draft.kind, error: errorMessage(err) }, "warn");
          continue;
        }
        if (done.has(report.fingerprint)) continue;
        done.add(report.fingerprint);
        outcomes.push(await this.handle(draft, report, state.redaction, served, !state.unusable));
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
   * The exact payload report_bug would receive for a report: redacted again with Quiver's
   * context and scanned. send() and `report-bug --dry-run` both use this, so they match.
   */
  async prepare(raw: BugReport): Promise<Prepared> {
    const state = await this.redaction();
    if (state.unusable) return { ok: false, reason: state.unusable };
    const parsed = BugReportSchema.safeParse(this.redactReport(raw, state.redaction));
    if (!parsed.success) return { ok: false, reason: `the report is not valid: ${parsed.error.issues.map((i) => i.message).join("; ")}` };
    const hit = state.redaction.scan(scanText(parsed.data));
    if (hit) return { ok: false, reason: `the leak scan matched ${hit.rule}`, rule: hit.rule };
    return { ok: true, report: parsed.data };
  }

  /**
   * Sends a report a person approved (carry-out of an "ask" decision, or `artemis report-bug`).
   * Throws when it cannot be sent safely, or report_bug fails.
   */
  async send(raw: BugReport): Promise<{ resultUrl?: string; outcome: BugOutcomeKind }> {
    this.busy = true;
    try {
      const prepared = await this.prepare(raw);
      if (!prepared.ok) {
        if (prepared.rule) {
          this.log("bug.blocked", { fingerprint: raw.fingerprint, area: raw.area, kind: raw.kind, rule: prepared.rule }, "error");
          throw new Error(`bug report blocked by the leak scan: ${prepared.rule}`);
        }
        throw new Error(`bug report not sent: ${prepared.reason}`);
      }
      const report = prepared.report;
      if (!(await this.served())) {
        this.draft(report);
        return { outcome: "drafted" };
      }
      const result = BugReportResultSchema.parse(await this.opts.quiver!.call(REPORT_BUG_TOOL, report));
      this.log("bug.report", { outcome: result.status, report, issue_identifier: result.issue_identifier ?? null, issue_url: result.issue_url ?? null });
      return { outcome: result.status, ...(result.issue_url ? { resultUrl: result.issue_url } : {}) };
    } finally {
      this.busy = false;
    }
  }

  private async handle(draft: BugDraft, full: BugReport, redaction: Redaction, served: boolean, namesStripped: boolean): Promise<BugOutcome> {
    const fingerprint = full.fingerprint;
    const passed = this.passScan(draft, full, redaction);
    if ("blocked" in passed) return passed.blocked;
    const { report, withheld } = passed;
    let gate;
    try {
      gate = reserve(this.store, fingerprint, this.now(), this.opts.config.bugReports.maxPerDay);
    } catch (err) {
      this.log("bug.store_failed", { fingerprint, error: errorMessage(err) }, "warn");
      return { fingerprint, outcome: "store_busy" };
    }
    const held = withheld ? { withheld: true, rule: withheld } : {};
    if (gate === "seen_recently" && this.mode === "ask" && served && this.opts.quiver) {
      // Reported in the last 7 days: a job that hits the same bug joins that decision, with no new report.
      const decisionId = this.recentDecision(fingerprint);
      if (decisionId) return { ...(await this.link(decisionId, report)), ...held };
    }
    if (gate !== "ok") {
      this.log("bug.skipped", { fingerprint, reason: gate });
      return { fingerprint, outcome: gate };
    }
    let sent: BugOutcome;
    try {
      sent = await this.dispatch(report, served, namesStripped, withheld);
    } catch (err) {
      // Never leave a "sending" reservation behind: it would hold the fingerprint for 7 days.
      try {
        release(this.store, fingerprint);
      } catch (e) {
        this.log("bug.store_failed", { fingerprint, error: errorMessage(e) }, "warn");
      }
      throw err;
    }
    const outcome: BugOutcome = { ...sent, ...held };
    try {
      const raisedBy = outcome.outcome === "asked" ? (report.job ?? report.skill) : undefined;
      settle(this.store, fingerprint, outcome.outcome, outcome.decisionId, raisedBy ? [jobKey(raisedBy)] : undefined);
    } catch (err) {
      this.log("bug.store_failed", { fingerprint, error: errorMessage(err) }, "warn");
    }
    return outcome;
  }

  /**
   * The report that may go on: the full one when it passes the leak scan. When it does not, ask
   * mode falls back to the structured fields auto mode sends (no message), so a person still
   * sees the bug; `withheld` then names the rule that held the message back.
   */
  private passScan(draft: BugDraft, full: BugReport, redaction: Redaction): { report: BugReport; withheld?: string } | { blocked: BugOutcome } {
    const fingerprint = full.fingerprint;
    const hit = redaction.scan(scanText(full));
    if (!hit) return { report: full };
    if (this.mode === "ask") {
      let structured: BugReport | undefined;
      try {
        structured = this.build(draft, redaction, true);
      } catch (err) {
        this.log("bug.build_failed", { area: draft.area, kind: draft.kind, error: errorMessage(err) }, "warn");
      }
      if (structured && !redaction.scan(scanText(structured))) {
        this.log("bug.withheld", { fingerprint, area: full.area, kind: full.kind, rule: hit.rule }, "warn");
        return { report: structured, withheld: hit.rule };
      }
    }
    this.log("bug.blocked", { fingerprint, area: full.area, kind: full.kind, rule: hit.rule }, "error");
    return { blocked: { fingerprint, outcome: "blocked", rule: hit.rule } };
  }

  private async dispatch(report: BugReport, served: boolean, namesStripped: boolean, withheld?: string): Promise<BugOutcome> {
    const fingerprint = report.fingerprint;
    const quiver = this.opts.quiver;
    if (served && quiver) {
      try {
        if (this.mode === "ask") {
          const { id: decisionId, created } = await quiver.raiseDecision({
            type: "yes_no",
            question: REPORT_QUESTION,
            summary: reportSummary(report, withheld ? WITHHELD_NOTE : undefined),
            recommend: "yes",
            reason: withheld
              ? "The agent hit what looks like a product bug. The full error message was withheld because it may contain private data."
              : "The agent hit what looks like a product bug. The report below has been redacted.",
            action: { skill: REPORT_BUG_SKILL, params: { report, jobs: report.job ?? report.skill ? [jobKey((report.job ?? report.skill)!)] : [] } },
            idempotency_key: `bug:${fingerprint}`,
            created_by: REPORT_BUG_SKILL,
          });
          // Quiver already holds a decision under this key: another job raised this bug first.
          if (!created) return await this.link(decisionId, report);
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
    return { fingerprint, outcome: "drafted", issueUrl: this.draft(report, namesStripped) };
  }

  /** The job keys the local store holds for a fingerprint's decision. */
  private storedJobs(fingerprint: string): string[] {
    try {
      return jobsFor(this.store.read(), fingerprint);
    } catch (err) {
      this.log("bug.store_failed", { fingerprint, error: errorMessage(err) }, "warn");
      return [];
    }
  }

  /** Adds a job to the local store's list for a fingerprint's decision. */
  private rememberJob(fingerprint: string, decisionId: string, job: string): void {
    try {
      addJob(this.store, fingerprint, decisionId, jobKey(job));
    } catch (err) {
      this.log("bug.store_failed", { fingerprint, error: errorMessage(err) }, "warn");
    }
  }

  /** The decision a recent report of this fingerprint raised, from the local store. */
  private recentDecision(fingerprint: string): string | undefined {
    try {
      return decisionFor(this.store.read(), fingerprint);
    } catch (err) {
      this.log("bug.store_failed", { fingerprint, error: errorMessage(err) }, "warn");
      return undefined;
    }
  }

  /**
   * Adds this run's job to the open decision another job raised for the same bug, as a comment
   * naming it, once per job. Only with an agent key: from a person's key, Quiver takes a comment
   * on a pending decision as their answer, which would approve the report.
   */
  private async link(decisionId: string, report: BugReport): Promise<BugOutcome> {
    const fingerprint = report.fingerprint;
    const quiver = this.opts.quiver!;
    const job = report.job ?? report.skill;
    try {
      const decision = await quiver.getDecision(decisionId);
      const named = job !== undefined && knownJobs(decision, this.storedJobs(fingerprint)).has(jobKey(job));
      if (decision.status === "pending" && job && !named && (await quiver.isAgentKey())) {
        await quiver.commentDecision(decisionId, `${ALSO_SEEN} ${job}.`);
        this.rememberJob(fingerprint, decisionId, job);
        this.log("bug.linked", { fingerprint, decision_id: decisionId, job });
      } else {
        this.log("bug.linked", { fingerprint, decision_id: decisionId, job: job ?? null, commented: false });
      }
      return { fingerprint, outcome: "linked", decisionId };
    } catch (err) {
      this.log("bug.link_failed", { fingerprint, decision_id: decisionId, error: errorMessage(err) }, "warn");
      return { fingerprint, outcome: "seen_recently", decisionId };
    }
  }

  /** Writes the report to the run log and prints the prefilled issue link. */
  private draft(report: BugReport, namesStripped = true): string {
    const issueUrl = newIssueUrl(report, { namesStripped });
    this.log("bug.report", { outcome: "drafted", report, issue_url: issueUrl, names_stripped: namesStripped });
    const print = this.opts.print ?? ((line: string) => process.stderr.write(`${line}\n`));
    const caveat = namesStripped ? "" : " Quiver's context was not available, so names from Quiver's context were not stripped.";
    print(`artemis: drafted a bug report (${report.fingerprint}); it was not sent.${caveat} Read it, then file it here if you want to: ${issueUrl}`);
    return issueUrl;
  }

  /**
   * The report for a draft. Auto sends no message at all: its error is the error type and code.
   * Ask keeps the whole redacted error, for the person who approves it.
   */
  private build(draft: BugDraft, redaction: Redaction, structuredOnly = this.mode === "auto"): BugReport {
    const redacted = redaction.redact((draft.error || "(no message)").slice(0, MAX_REDACT_INPUT));
    // A first line that still fails the leak scan stays out of the fingerprint, which leaves the
    // machine: the structured fields alone identify the bug, and no secret is hashed into it.
    const first = firstLine(redacted);
    const line = (redaction.scan(first) ? "" : normalizeError(first)) || "(no message)";
    const structured = [draft.errorType ?? draft.kind, draft.code].filter(Boolean).join(" ");
    const error = structuredOnly ? structured : redacted;
    const details = structuredDetails(draft);
    const versions = versionsOf(this.catalogVersion, redaction);
    const raw: BugReport = {
      title: `${draft.summary}: ${structuredOnly ? structured : firstLine(redacted)}`,
      area: draft.area,
      kind: draft.kind,
      ...(draft.tool ? { tool: draft.tool } : {}),
      ...(draft.skill ? { skill: draft.skill } : {}),
      ...(draft.job ? { job: draft.job } : {}),
      error,
      ...(details ? { details } : {}),
      versions,
      fingerprint: "pending",
    };
    const report = this.redactReport(raw, redaction);
    // The fingerprint reads the first line only (when it passes the scan), so ask and auto agree on it.
    // Not the skill or job: the same agent bug in several jobs is one report and one decision.
    const fingerprint = fingerprintOf({ area: report.area, kind: report.kind, tool: report.tool, errorType: draft.errorType, code: draft.code, frames: draft.frames, error: line });
    return BugReportSchema.parse({ ...report, fingerprint });
  }

  /** A new report with every string redacted and cut to report_bug's limits. */
  private redactReport(report: BugReport, redaction: Redaction): BugReport {
    const r = (s: string | undefined, max: number) => (s === undefined ? undefined : clamp(redaction.redact(s.slice(0, MAX_REDACT_INPUT)), max));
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
      error: r(report.error, ERROR_MAX) || "(no message)",
      ...(details ? { details } : {}),
    };
  }

  /**
   * The redaction, with names and domains from the config and Quiver's context. Sending is
   * refused when Quiver is there but its context could not be read, or gave no names: then
   * nothing tells the redactor which product, company or customers to strip.
   */
  private async redaction(): Promise<RedactionState> {
    let context: Record<string, unknown> = {};
    let unusable: string | null = null;
    if (this.opts.quiver) {
      try {
        context = await this.opts.quiver.getContext();
        if (namesFromContext(context).length === 0) unusable = "Quiver's context has no product, company or customer names to strip";
      } catch (err) {
        unusable = "Quiver's context could not be read, so product names cannot be stripped";
        this.log("bug.context_failed", { error: errorMessage(err) }, "warn");
      }
    } else {
      unusable = "Quiver is not connected, so its context could not be read";
    }
    const input: RedactionInput = {
      config: this.opts.config,
      names: namesFrom(this.opts.config, context),
      domains: domainsFrom(this.opts.config, context),
      ...(this.opts.home ? { home: this.opts.home } : {}),
    };
    return { redaction: (this.opts.makeRedaction ?? createRedaction)(input), unusable };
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
