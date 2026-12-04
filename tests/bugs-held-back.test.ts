// Bug reports the agent's own fields used to block: the catalog commit in versions tripped the
// long-token rule on every report captured after a skill loaded. And reports the privacy check
// does hold back still reach a person (structured fields only) and show in the run's finding.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BugReportSchema, CATALOG_VERSION, COMMIT, REPORT_BUG_SKILL, type BugReport } from "../src/bugs/contract.ts";
import { createRedaction } from "../src/bugs/redact.ts";
import { BugReporter, REPORT_QUESTION, scanText, WITHHELD_NOTE, type BugReporterOptions } from "../src/bugs/reporter.ts";
import { MemoryBugStore } from "../src/bugs/store.ts";
import type { FakeQuiver } from "../src/eval/fake-quiver.ts";
import { defineJob } from "../src/job.ts";
import { HELD_BACK_METRIC, type Finding } from "../src/runner/finding.ts";
import { runJob } from "../src/runner/index.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { CATALOG, factoryFor, fakeQuiver, finish, fixedNow, makeConfig, ROOT, ScriptedAdapter } from "./helpers.ts";
import type { ProviderResult } from "../src/gateway/types.ts";
import { extractJson } from "../src/util/json.ts";

/** The public catalog commit from the real runs. */
const CATALOG_SHA = "f54d0b7af05df6cfe758e59bdd7c6f690abfb8d8";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl";

const tmp = mkdtempSync(join(tmpdir(), "artemis-heldback-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(join(ROOT, "runs-test"), { recursive: true, force: true });
});

function serveReportBug(fake: FakeQuiver): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  fake.tools["report_bug"] = {
    description: "File a product bug with Built for Devs.",
    handler: (a) => {
      calls.push(a);
      return { status: "filed", issue_identifier: "BFD-7", issue_url: "https://linear.app/bfd/issue/BFD-7" };
    },
  };
  return calls;
}

function reporterFor(client: BugReporterOptions["quiver"], mode: "ask" | "auto") {
  const sink = new MemorySink();
  const log = new RunLog({ job: "demo-job", runId: "run_1", sink, redact: (v) => v });
  const config = makeConfig({ bugReports: { mode } });
  const reporter = new BugReporter({ config, quiver: client, log: () => log, now: fixedNow(), store: new MemoryBugStore(), print: () => undefined, home: "/Users/jane" });
  return { reporter, sink, config };
}

/** An error thrown inside the package, as the judge's cut-off JSON threw it. */
function packageError(modelText: string): unknown {
  try {
    extractJson(modelText);
  } catch (err) {
    return err;
  }
  throw new Error("expected extractJson to throw");
}

const runFailed = { source: "run_failed" as const, step: "score", error: packageError('{"dimensions":[{"name":'), skill: "weekly-report", job: "weekly-report" };

const reportOf = (d: Record<string, unknown>): BugReport => BugReportSchema.parse((d["action"] as { params: { report: unknown } }).params.report);

describe("versions in a bug report", () => {
  it("the schema checks each version's exact format", () => {
    const base = { title: "weekly-report run failed at score", area: "artemis-agent", kind: "run_failed", error: "Error", fingerprint: "artemis-agent:run_failed:0123456789abcdef" };
    const ok = (versions: Record<string, string>) => BugReportSchema.safeParse({ ...base, versions }).success;
    expect(ok({ quiver_catalog: CATALOG_SHA, artemis_agent: "0.3.1", node: "v22.18.0" })).toBe(true);
    expect(ok({ quiver_catalog: "f54d0b7" })).toBe(true);
    expect(ok({ quiver_catalog: "0.9.0" })).toBe(true);
    expect(ok({ artemis_agent: "1.0.0-beta.2+build.5" })).toBe(true);
    expect(ok({ quiver_catalog: "F54D0B7AF05DF6CFE758" })).toBe(false);
    expect(ok({ quiver_catalog: "sk-ant-api03-abcdefghijklmnop" })).toBe(false);
    expect(ok({ quiver_catalog: "main" })).toBe(false);
    expect(ok({ artemis_agent: "0.3.1 acme.internal" })).toBe(false);
    expect(ok({ node: "22.18.0" })).toBe(false);
    expect(ok({ other: "1.0.0" })).toBe(false);
  });

  it("takes a commit only at a git length (7, 12, 40 or 64 hex), so another hex run is never exempt", () => {
    const hex = (n: number) => "0123456789abcdef".repeat(5).slice(0, n);
    for (const n of [7, 12, 40, 64]) {
      expect(COMMIT.test(hex(n))).toBe(true);
      expect(CATALOG_VERSION.test(hex(n))).toBe(true);
    }
    for (const n of [8, 11, 16, 24, 32, 39, 41, 63]) {
      expect(COMMIT.test(hex(n))).toBe(false);
      expect(CATALOG_VERSION.test(hex(n))).toBe(false);
    }
    // A 32-hex run in versions is scanned like any other text.
    const report = BugReportSchema.parse({ title: "weekly-report run failed at score", area: "artemis-agent", kind: "run_failed", error: "Error", fingerprint: "artemis-agent:run_failed:0123456789abcdef", versions: { quiver_catalog: hex(40) } });
    expect(scanText({ ...report, versions: { quiver_catalog: hex(32) } })).toContain(hex(32));
    expect(scanText(report)).not.toContain(hex(40));
  });

  it("a report whose only long token is the catalog commit passes the leak scan", () => {
    const report = BugReportSchema.parse({
      title: "weekly-report run failed at score: Error",
      area: "artemis-agent",
      kind: "run_failed",
      skill: "weekly-report",
      job: "weekly-report",
      error: "Error",
      details: "Step: score\nError type: Error\nStack:\nat extractJson (src/util/json.ts)\nat scoreOutput (src/scoring/index.ts)",
      versions: { quiver_catalog: CATALOG_SHA, artemis_agent: "0.3.1", node: "v22.18.0" },
      fingerprint: "artemis-agent:run_failed:0123456789abcdef",
    });
    const redaction = createRedaction({ config: makeConfig(), names: [], home: "/Users/jane" });
    // Scanned as free text, the commit trips the long-token rule; the scanned text leaves versions out.
    expect(redaction.scan(Object.values(report.versions ?? {}).join("\n"))).toEqual({ rule: "long token" });
    expect(scanText(report)).not.toContain(CATALOG_SHA);
    expect(redaction.scan(scanText(report))).toBeNull();
  });

  it("the agent's own ids and names do not trip the scan", () => {
    const redaction = createRedaction({ config: makeConfig(), names: [], home: "/Users/jane" });
    for (const own of ["artemis-agent:run_failed:9f8e7d6c5b4a3210", "quiver:tool_error:0123456789abcdef", "content-performance", "competitor-watch", "save_research_entry", "at runSkill (dist/src/runner/skill.js)"]) {
      expect(redaction.scan(own)).toBeNull();
    }
  });

  it("asks with a report that carries the catalog commit (ask), and files it (auto)", async () => {
    for (const mode of ["ask", "auto"] as const) {
      const { fake, client } = await fakeQuiver();
      const calls = serveReportBug(fake);
      const { reporter } = reporterFor(client, mode);
      reporter.setCatalogVersion(CATALOG_SHA);
      reporter.capture(runFailed);
      const [out] = await reporter.flush();
      expect(out).toMatchObject({ outcome: mode === "ask" ? "asked" : "filed" });
      expect(out!.withheld).toBeUndefined();
      const report = mode === "ask" ? reportOf(fake.decisions[0]!) : BugReportSchema.parse(calls[0]);
      expect(report.versions).toMatchObject({ quiver_catalog: CATALOG_SHA, node: process.version });
      // Carry-out of a yes prepares the same report again and it still passes.
      expect(await reporter.prepare(report)).toEqual({ ok: true, report });
    }
  });

  it("drops a catalog version that is not a commit or semver instead of failing the report", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    const { reporter } = reporterFor(client, "ask");
    reporter.setCatalogVersion("catalog of acme.internal");
    reporter.capture(runFailed);
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "asked" });
    const report = reportOf(fake.decisions[0]!);
    expect(report.versions?.quiver_catalog).toBeUndefined();
    expect(report.versions?.node).toBe(process.version);
  });
});

describe("a report the privacy check holds back", () => {
  it("still raises the ask decision, with only the fields auto would send and a note why", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const { reporter, sink } = reporterFor(client, "ask");
    reporter.setCatalogVersion(CATALOG_SHA);
    reporter.capture({ ...runFailed, error: packageError(`{bearer: ${JWT}`) });
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "asked", withheld: true, rule: "jwt" });
    expect(calls).toHaveLength(0);
    const d = fake.decisions[0]!;
    expect(d).toMatchObject({ type: "yes_no", question: REPORT_QUESTION, action: { skill: REPORT_BUG_SKILL } });
    expect(String(d["summary"])).toContain(WITHHELD_NOTE);
    expect(String(d["reason"])).toContain("withheld because it may contain private data");
    expect(JSON.stringify(d)).not.toContain("eyJ");
    const report = reportOf(d);
    expect(report).toMatchObject({ area: "artemis-agent", kind: "run_failed", skill: "weekly-report", job: "weekly-report", error: "Error", fingerprint: out!.fingerprint });
    expect(report.title).toBe("weekly-report run failed at score: Error");
    expect(report.details).toContain("Step: score");
    expect(report.versions?.quiver_catalog).toBe(CATALOG_SHA);
    expect(sink.records().find((r) => r["event"] === "bug.withheld")).toMatchObject({ rule: "jwt", fingerprint: out!.fingerprint });
    // The structured report a yes would send passes the check on its own.
    expect((await reporter.prepare(report)).ok).toBe(true);
  });

  it("leaves a message that fails the scan out of the fingerprint, so its secret is not hashed into it", async () => {
    // Letters only, so the fingerprint's own normalizing (ids, numbers) does not collapse them.
    const tokens = ["eyJhbGciOiJIUzIxNiJ.eyJzdWIiOiJqYW5lIn.abcdefghsig", "eyJxyzqrstuvwabcdef.eyJmnopqrstuvwxyz.zyxwvutsig"];
    const fingerprints: string[] = [];
    for (const token of tokens) {
      const { fake, client } = await fakeQuiver();
      serveReportBug(fake);
      const { reporter } = reporterFor(client, "ask");
      reporter.capture({ ...runFailed, error: packageError(`{bearer: ${token}`) });
      const [out] = await reporter.flush();
      expect(out).toMatchObject({ outcome: "asked", withheld: true });
      fingerprints.push(out!.fingerprint);
    }
    // Two different secrets in the same bug: one fingerprint, from the structured fields alone.
    expect(fingerprints[0]).toBe(fingerprints[1]);
    // A message that passes the scan still counts toward the fingerprint.
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    const { reporter } = reporterFor(client, "ask");
    reporter.capture({ ...runFailed, error: packageError("{bearer: none") });
    const [clean] = await reporter.flush();
    expect(clean!.withheld).toBeUndefined();
    expect(clean!.fingerprint).not.toBe(fingerprints[0]);
  });
});

const scored = defineJob({ name: "weekly-report", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 60, hosted: true });

/** The fixture catalog, pinned at the real catalog commit (what hosted Quiver serves). */
function pinnedCatalog(): string {
  const dir = join(tmp, "catalog");
  cpSync(CATALOG, dir, { recursive: true });
  writeFileSync(join(dir, "skills", "PINNED_VERSION"), `${CATALOG_SHA}\n`);
  return dir;
}

const cut = (outputTokens: number): ProviderResult => ({ text: '{"dimensions":[{"name":"Specificity","score":4,"reason":"The post names', toolCalls: [], usage: { inputTokens: 3000, outputTokens }, stopReason: "max_tokens" });

function runDeps(client: Awaited<ReturnType<typeof fakeQuiver>>["client"], adapter: ScriptedAdapter, extra: Partial<NonNullable<Parameters<typeof runJob>[1]["bugs"]>> = {}) {
  return { config: makeConfig({ bugReports: { mode: "ask" } }), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: fixedNow(), env: {}, bugs: { store: new MemoryBugStore(), print: () => undefined, ...extra } };
}

const bugDecisions = (fake: FakeQuiver) => fake.decisions.filter((d) => d["question"] === REPORT_QUESTION);
const noted = (finding: Finding | undefined) => finding?.noted.filter((n) => n.metric === HELD_BACK_METRIC) ?? [];

describe("in a run", () => {
  it("a judge cut off twice fails at score with a plain error and a sendable bug report (today's case)", async () => {
    const { fake, client } = await fakeQuiver({ catalogDir: pinnedCatalog() });
    serveReportBug(fake);
    const adapter = new ScriptedAdapter([finish({ output: "Weekly report.", headline: "1 report", line: "One report." }), cut(8192), cut(16384)]);
    const out = await runJob({ job: scored }, runDeps(client, adapter));
    expect(out.status).toBe("failed");
    expect(out.reason).toContain("The scoring step's output was cut off at 16384 tokens.");
    expect(out.finding?.failed_step).toBe("score");
    const [d] = bugDecisions(fake);
    expect(d).toBeDefined();
    const report = reportOf(d!);
    expect(report).toMatchObject({ area: "artemis-agent", kind: "run_failed", job: "weekly-report", skill: "demo-post" });
    expect(report.versions?.quiver_catalog).toBe(CATALOG_SHA);
    expect(report.error).toContain("cut off at 16384 tokens");
    expect(String(d!["summary"])).not.toContain(WITHHELD_NOTE);
    expect(noted(out.finding)).toEqual([]);
  });

  it("a run whose bug report is held back says so in its finding's noted lines", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    // A crash in the agent loop whose message carries a token: the message is withheld, the structured report is asked.
    const crashing = new ScriptedAdapter([() => { throw new TypeError(`Cannot read properties of undefined (token ${JWT})`); }]);
    const out = await runJob({ job: defineJob({ ...scored, name: "leaky-job" }) }, runDeps(client, crashing));
    expect(out.status).toBe("failed");
    expect(noted(out.finding)).toEqual([{ metric: HELD_BACK_METRIC, value: 1, delta: null, range: "not established" }]);
    expect(out.finding?.headline).toBe("0 outputs");
    expect(bugDecisions(fake)).toHaveLength(1);
    expect(JSON.stringify(bugDecisions(fake)[0])).not.toContain("eyJ");
    // Quiver's run record carries the same finding, so the Runs page shows it on any host.
    const run = fake.runs.find((r) => r.id === out.runId)!;
    expect(noted(run.summary as Finding)).toHaveLength(1);
  });

  it("a fully blocked report still counts in the noted line", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    const crashing = new ScriptedAdapter([() => { throw new TypeError("Cannot read properties of undefined (reading 'content')"); }]);
    const blockAll = () => ({ redact: (t: string) => t, scan: () => ({ rule: "secret" }) });
    const out = await runJob({ job: defineJob({ ...scored, name: "blocked-job" }) }, runDeps(client, crashing, { makeRedaction: blockAll }));
    expect(out.status).toBe("failed");
    expect(bugDecisions(fake)).toHaveLength(0);
    expect(noted(out.finding)).toEqual([expect.objectContaining({ metric: HELD_BACK_METRIC, value: 1 })]);
  });
});
