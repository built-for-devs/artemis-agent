// Review fixes for bug reporting: a version label can carry a private name; reports saved with
// the old "local" catalog version still load and send; a bug decision from a run is in its
// finding (so the webhook fires); and reporting cannot hold a run's final write past a 429.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BugReportSchema, REPORT_BUG_SKILL } from "../src/bugs/contract.ts";
import { createRedaction } from "../src/bugs/redact.ts";
import { BugReporter, REPORT_QUESTION, scanText } from "../src/bugs/reporter.ts";
import { MemoryBugStore } from "../src/bugs/store.ts";
import { planFor } from "../src/carryout/route.ts";
import { lastBugReport } from "../src/commands/report-bug.ts";
import type { FakeQuiver } from "../src/eval/fake-quiver.ts";
import { defineJob } from "../src/job.ts";
import type { Decision } from "../src/quiver/client.ts";
import { runJob } from "../src/runner/index.ts";
import { HELD_BACK_METRIC, type Finding } from "../src/runner/finding.ts";
import { runCarryoutCycle } from "../src/runtime.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { extractJson } from "../src/util/json.ts";
import { factoryFor, fakeQuiver, finish, fixedNow, makeConfig, ROOT, ScriptedAdapter, toolCall } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "artemis-bugreview-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(join(ROOT, "runs-test"), { recursive: true, force: true });
});

function serveReportBug(fake: FakeQuiver): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  fake.tools["report_bug"] = { description: "File a product bug.", handler: (a) => (calls.push(a), { status: "filed" }) };
  return calls;
}

function packageError(modelText: string): unknown {
  try {
    extractJson(modelText);
  } catch (err) {
    return err;
  }
  throw new Error("expected extractJson to throw");
}

const runFailed = { source: "run_failed" as const, step: "score", error: packageError('{"dimensions":['), skill: "weekly-report", job: "weekly-report" };

describe("a version label that names the client", () => {
  // The fixture workspace's context names the product Relaywire.
  it("is dropped from a report auto sends, and the report still goes", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const reporter = new BugReporter({ config: makeConfig({ bugReports: { mode: "auto" } }), quiver: client, store: new MemoryBugStore(), print: () => undefined, now: fixedNow() });
    reporter.setCatalogVersion("1.2.0-relaywire.3");
    reporter.capture(runFailed);
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "filed" });
    const sent = BugReportSchema.parse(calls[0]);
    expect(JSON.stringify(sent)).not.toMatch(/relaywire/i);
    expect(sent.versions?.quiver_catalog).toBeUndefined();
    expect(sent.versions?.node).toBe(process.version);
  });

  it("is caught by the leak scan when a report carries it anyway", () => {
    const redaction = createRedaction({ config: makeConfig(), names: ["Relaywire"], home: "/Users/jane" });
    const base = { title: "weekly-report run failed at score: Error", area: "artemis-agent", kind: "run_failed", error: "Error", fingerprint: "artemis-agent:run_failed:0123456789abcdef" };
    expect(redaction.scan(scanText(BugReportSchema.parse({ ...base, versions: { quiver_catalog: "1.2.0-relaywire.3" } })))).toEqual({ rule: "name" });
    // A plain commit or semver is never scanned as a long token.
    expect(redaction.scan(scanText(BugReportSchema.parse({ ...base, versions: { quiver_catalog: "f54d0b7af05df6cfe758e59bdd7c6f690abfb8d8", artemis_agent: "0.3.1", node: "v22.18.0" } })))).toBeNull();
  });
});

describe("reports saved with the old local catalog version", () => {
  const report = {
    title: "weekly-report run failed at score: Error",
    area: "artemis-agent",
    kind: "run_failed",
    job: "weekly-report",
    error: "Error",
    versions: { quiver_catalog: "local", artemis_agent: "0.3.1", node: "v22.18.0" },
    fingerprint: "artemis-agent:run_failed:0123456789abcdef",
  };

  it("an approval made before the upgrade is still carried out with the report as approved", async () => {
    const plan = planFor({ id: "d1", type: "yes_no", question: REPORT_QUESTION, status: "answered", answer: { choice: "yes" }, action: { skill: REPORT_BUG_SKILL, params: { report } } } as Decision);
    expect(plan.kind).toBe("report_bug");
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const reporter = new BugReporter({ config: makeConfig(), quiver: client, store: new MemoryBugStore(), print: () => undefined, now: fixedNow() });
    await reporter.send(BugReportSchema.parse(report));
    expect(calls).toEqual([report]);
  });

  it("report-bug still reads it from the run log", () => {
    const dir = join(tmp, "runs-local");
    mkdirSync(join(dir, "weekly-report"), { recursive: true });
    const log = new RunLog({ job: "weekly-report", runId: "run_old", sink: { write: (l) => appendFileSync(join(dir, "weekly-report", "run_old.jsonl"), `${l}\n`) }, redact: (v) => v });
    log.event("run.failed", { step: "score" });
    log.event("bug.report", { outcome: "asked", report, decision_id: "dec_1" });
    expect(lastBugReport(dir)).toMatchObject({ outcome: "asked", report });
  });
});

const job = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 600, hosted: true });

describe("a bug decision raised by a run", () => {
  it("is in the run's finding and decisions, so the webhook tells the operator", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    fake.transient.set("save_artifact", { message: "Internal server error: null value in column org_id", times: 1 });
    const adapter = new ScriptedAdapter([toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" }), finish({ output: "", headline: "0 drafts", line: "none", nothing_new: true })]);
    const posted: string[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => (posted.push(String(init?.body ?? "")), new Response("ok")));
    const out = await runJob(
      { job },
      { config: makeConfig({ bugReports: { mode: "ask" }, notify: { webhook: "https://hooks.example.com/x" } }), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: fixedNow(), env: {}, fetch, bugs: { store: new MemoryBugStore(), print: () => undefined } },
    );
    expect(out.status).toBe("done");
    const bug = fake.decisions.find((d) => d["question"] === REPORT_QUESTION)!;
    expect(bug).toBeDefined();
    expect(out.decisionIds).toContain(bug.id);
    expect(out.finding?.produced).toContainEqual({ kind: "decision", id: bug.id });
    expect(posted).toHaveLength(1);
    // The webhook names no report text.
    expect(posted[0]).not.toContain("org_id");
    const run = fake.runs.find((r) => r.id === out.runId)!;
    expect(run.decisions_created).toBe(1);
  });
});

describe("reporting at the end of a run", () => {
  it("never waits out a Quiver 429 before the run's final write", async () => {
    const sleep = vi.fn(async () => undefined);
    const { fake, client } = await fakeQuiver({ sleep });
    serveReportBug(fake);
    // The context step has read the context; reporting's own get_context is then rate limited.
    const crashing = new ScriptedAdapter([
      () => {
        fake.transient.set("get_context", { message: "429 Too Many Requests", times: 5 });
        throw new TypeError("Cannot read properties of undefined (reading 'content')");
      },
    ]);
    const out = await runJob({ job }, { config: makeConfig({ bugReports: { mode: "ask" } }), quiver: client, adapterFactory: factoryFor(crashing), sink: new MemorySink(), now: fixedNow(), env: {}, sleep, bugs: { store: new MemoryBugStore(), print: () => undefined } });
    expect(out.status).toBe("failed");
    expect(sleep).not.toHaveBeenCalled();
    expect(fake.runs.find((r) => r.id === out.runId)?.status).toBe("failed");
  });
});

describe("reporting that runs past its budget", () => {
  it("does not hold up the run's final write", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    const crashing = new ScriptedAdapter([
      () => {
        // Reporting reads the context again; that call now never answers.
        fake.tools["get_context"] = { description: "Read the context.", handler: () => new Promise(() => undefined) };
        throw new TypeError("Cannot read properties of undefined (reading 'content')");
      },
    ]);
    const sink = new MemorySink();
    const out = await runJob({ job }, { config: makeConfig({ bugReports: { mode: "ask" } }), quiver: client, adapterFactory: factoryFor(crashing), sink, now: fixedNow(), env: {}, bugs: { store: new MemoryBugStore(), print: () => undefined, flushBudgetMs: 50 } });
    expect(out.status).toBe("failed");
    expect(fake.runs.find((r) => r.id === out.runId)?.status).toBe("failed");
    expect(sink.records().find((r) => r["event"] === "bug.flush_slow")).toMatchObject({ budget_ms: 50 });
  });
});

describe("bug reports in a carry-out cycle", () => {
  const report = { title: "save_artifact returned an unexpected error", area: "quiver", kind: "tool_error", tool: "save_artifact", error: "Internal error", fingerprint: "quiver:tool_error:0123456789abcdef" };
  const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl";

  async function approvedCycle(opts: { flushBudgetMs?: number; sleep?: () => Promise<void> } = {}) {
    const sleep = opts.sleep ?? (async () => undefined);
    const { fake, client } = await fakeQuiver({ sleep });
    serveReportBug(fake);
    fake.decisions.push({ id: "dec_bug", type: "yes_no", question: REPORT_QUESTION, status: "answered", answer: { choice: "yes" }, answered_at: "2026-11-27T09:00:00.000Z", action: { skill: REPORT_BUG_SKILL, params: { report } } });
    // Closing the decision hits a server fault that echoes a token: a bug, whose message must be held back.
    fake.transient.set("complete_decision", { message: `Internal server error near ${JWT}`, times: 1 });
    const sink = new MemorySink();
    const res = await runCarryoutCycle(makeConfig({ bugReports: { mode: "ask" } }), { quiver: client, jobs: new Map(), now: fixedNow(), sink, env: {}, sleep, bugs: { store: new MemoryBugStore(), print: () => undefined, ...(opts.flushBudgetMs !== undefined ? { flushBudgetMs: opts.flushBudgetMs } : {}) } });
    const run = fake.runs.find((r) => r.job === "carryout")!;
    return { fake, res, run, sink };
  }

  it("are sent before the cycle's final write, so its finding has the held-back line and the bug decision", async () => {
    const { fake, run } = await approvedCycle();
    const summary = run.summary as Finding;
    expect(summary.noted).toEqual([expect.objectContaining({ metric: HELD_BACK_METRIC, value: 1 })]);
    const bug = fake.decisions.find((d) => d.id !== "dec_bug" && d["question"] === REPORT_QUESTION)!;
    expect(bug).toBeDefined();
    expect(JSON.stringify(bug)).not.toContain("eyJ");
    expect(summary.produced).toContainEqual({ kind: "decision", id: bug.id });
  });

  it("never wait out a 429 before the cycle's final write", async () => {
    // Quiver's 429 waits; carry-out's own retries (closing a decision) use the cycle's sleep.
    const sleep = vi.fn(async () => undefined);
    const { fake, client } = await fakeQuiver({ sleep });
    serveReportBug(fake);
    fake.decisions.push({ id: "dec_bug", type: "yes_no", question: REPORT_QUESTION, status: "answered", answer: { choice: "yes" }, answered_at: "2026-11-27T09:00:00.000Z", action: { skill: REPORT_BUG_SKILL, params: { report } } });
    fake.transient.set("complete_decision", { message: "Internal server error: null value in column org_id", times: 1 });
    // The cycle reads the context once to send the approved report; reporting's own read is rate limited.
    const original = fake.tools["get_context"]!;
    let reads = 0;
    fake.tools["get_context"] = { ...original, handler: (a) => (++reads > 1 ? Promise.reject(new Error("429 Too Many Requests")) : original.handler(a)) };
    await runCarryoutCycle(makeConfig({ bugReports: { mode: "ask" } }), { quiver: client, jobs: new Map(), now: fixedNow(), sink: new MemorySink(), env: {}, sleep: async () => undefined, bugs: { store: new MemoryBugStore(), print: () => undefined } });
    expect(reads).toBeGreaterThan(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(fake.runs.find((r) => r.job === "carryout")?.status).toBe("done");
  });
});

describe("review of #15: the run's end on a host that kills the function", () => {
  it("skips the bug flush when the job finishes 10 s before its timeout (not the lock's)", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    const short = defineJob({ ...job, timeoutSec: 60 });
    let t = Date.parse("2026-11-27T10:00:00.000Z");
    const crashing = new ScriptedAdapter([
      () => {
        // The run has used 50 of its 60 seconds when it fails.
        t += 50_000;
        throw new TypeError("Cannot read properties of undefined (reading 'content')");
      },
    ]);
    const sink = new MemorySink();
    const out = await runJob({ job: short }, { config: makeConfig({ bugReports: { mode: "ask" } }), quiver: client, adapterFactory: factoryFor(crashing), sink, now: () => new Date(t), env: {}, bugs: { store: new MemoryBugStore(), print: () => undefined } });
    expect(out.status).toBe("failed");
    expect(sink.records().find((r) => r["event"] === "bug.flush_skipped")).toMatchObject({ time_left_ms: 10_000 });
    // The final write went first; a report not sent before it is only tried after it.
    const run = fake.runs.find((r) => r.id === out.runId)!;
    expect(run.status).toBe("failed");
    const bug = fake.decisions.find((d) => d["question"] === REPORT_QUESTION);
    if (bug) expect((run.summary as Finding).produced).not.toContainEqual({ kind: "decision", id: bug.id });
  });

  it("measures against the host's function limit when it is shorter than the job's timeout", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    // Vercel Hobby stops a function at 300 s; the job allows 600 s.
    let t = Date.parse("2026-11-27T10:00:00.000Z");
    const crashing = new ScriptedAdapter([
      () => {
        t += 290_000;
        throw new TypeError("Cannot read properties of undefined (reading 'content')");
      },
    ]);
    const sink = new MemorySink();
    await runJob({ job }, { config: makeConfig({ host: "vercel", vercel: { plan: "hobby" }, bugReports: { mode: "ask" } }), quiver: client, adapterFactory: factoryFor(crashing), sink, now: () => new Date(t), env: {}, bugs: { store: new MemoryBugStore(), print: () => undefined } });
    expect(sink.records().find((r) => r["event"] === "bug.flush_skipped")).toMatchObject({ time_left_ms: 10_000 });
  });

  it("once the flush budget is spent, the final write may wait out a 429 while the flush still hangs", async () => {
    const sleep = vi.fn(async () => undefined);
    const { fake, client } = await fakeQuiver({ sleep });
    serveReportBug(fake);
    const crashing = new ScriptedAdapter([
      () => {
        // Reporting's context read never answers, and run_finished is rate limited once.
        fake.tools["get_context"] = { description: "Read the context.", handler: () => new Promise(() => undefined) };
        fake.transient.set("run_finished", { message: "429 Too Many Requests", times: 1 });
        throw new TypeError("Cannot read properties of undefined (reading 'content')");
      },
    ]);
    const out = await runJob({ job }, { config: makeConfig({ bugReports: { mode: "ask" } }), quiver: client, adapterFactory: factoryFor(crashing), sink: new MemorySink(), now: fixedNow(), env: {}, sleep, bugs: { store: new MemoryBugStore(), print: () => undefined, flushBudgetMs: 50 } });
    expect(out.status).toBe("failed");
    expect(sleep).toHaveBeenCalled();
    expect(fake.runs.find((r) => r.id === out.runId)?.status).toBe("failed");
  });
});
