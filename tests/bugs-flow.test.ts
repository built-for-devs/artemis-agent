import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { reportCliCrash, reportCrash } from "../src/bugs/crash.ts";
import { BugReportSchema, REPORT_BUG_SKILL } from "../src/bugs/contract.ts";
import { BugReporter, type BugReporterOptions } from "../src/bugs/reporter.ts";
import { MemoryBugStore } from "../src/bugs/store.ts";
import { planFor } from "../src/carryout/route.ts";
import { doctor } from "../src/commands/doctor.ts";
import { formatBugPreview, lastBugReport } from "../src/commands/report-bug.ts";
import type { ArtemisConfigInput } from "../src/config.ts";
import type { FakeQuiver } from "../src/eval/fake-quiver.ts";
import { defineJob } from "../src/job.ts";
import type { Decision } from "../src/quiver/client.ts";
import { runJob } from "../src/runner/index.ts";
import { runCarryoutCycle } from "../src/runtime.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { doctorFetch, factoryFor, fakeQuiver, finish, fixedNow, makeConfig, ScriptedAdapter, toolCall } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "artemis-bugflow-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Adds Hosted Quiver's report_bug to the fake and records each call. */
function serveReportBug(fake: FakeQuiver, status: "filed" | "duplicate" | "disabled" = "filed"): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  fake.tools["report_bug"] = {
    description: "File a product bug with Built for Devs.",
    handler: (a) => {
      calls.push(a);
      return status === "filed" ? { status, issue_identifier: "BFD-7", issue_url: "https://linear.app/bfd/issue/BFD-7" } : { status };
    },
  };
  return calls;
}

function setup(mode: "ask" | "auto" | "off", extra: Partial<BugReporterOptions> = {}, cfg: Partial<ArtemisConfigInput> = {}) {
  const sink = new MemorySink();
  const log = new RunLog({ job: "demo-job", runId: "run_1", sink, redact: (v) => v });
  const printed: string[] = [];
  const store = new MemoryBugStore();
  const config = makeConfig({ bugReports: { mode }, ...cfg });
  const opts = (quiver: BugReporterOptions["quiver"]): BugReporterOptions => ({ config, quiver, log: () => log, now: fixedNow(), store, print: (l) => printed.push(l), home: "/Users/jane", ...extra });
  return { sink, printed, store, config, opts };
}

const toolError = { source: "tool_error" as const, tool: "save_artifact", message: "Internal error: relation artifacts_v2 does not exist (row 12)", via: "code" as const, skill: "demo-post", job: "demo-job" };

describe("bug reporter modes", () => {
  it("auto files once with Quiver's report_bug and logs exactly what was sent", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const s = setup("auto");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture(toolError);
    reporter.capture({ ...toolError, message: "Internal error: relation artifacts_v2 does not exist (row 99)" });
    const out = await reporter.flush();
    expect(out).toEqual([expect.objectContaining({ outcome: "filed", issueUrl: "https://linear.app/bfd/issue/BFD-7" })]);
    expect(calls).toHaveLength(1);
    const sent = BugReportSchema.parse(calls[0]);
    expect(sent).toMatchObject({ area: "quiver", kind: "tool_error", tool: "save_artifact", skill: "demo-post", job: "demo-job" });
    expect(sent.versions?.node).toBe(process.version);
    expect(sent.versions?.artemis_agent).toMatch(/^\d+\.\d+\.\d+/);
    const logged = s.sink.records().find((r) => r["event"] === "bug.report");
    expect(logged).toMatchObject({ outcome: "filed", report: sent });
    // A second run the same week sends nothing for the same fingerprint.
    const again = new BugReporter(s.opts(client));
    again.capture(toolError);
    expect(await again.flush()).toEqual([expect.objectContaining({ outcome: "seen_recently" })]);
    expect(calls).toHaveLength(1);
  });

  it("respects maxPerDay", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const s = setup("auto", {}, { bugReports: { mode: "auto", maxPerDay: 1 } });
    const reporter = new BugReporter(s.opts(client));
    reporter.capture(toolError);
    reporter.capture({ ...toolError, tool: "update_artifact" });
    const out = await reporter.flush();
    expect(out.map((o) => o.outcome)).toEqual(["filed", "capped"]);
    expect(calls).toHaveLength(1);
  });

  it("ask raises a yes_no decision that carry-out turns into report_bug", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const s = setup("ask");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture(toolError);
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "asked" });
    expect(calls).toHaveLength(0);
    const d = fake.decisions[0]!;
    expect(d).toMatchObject({ type: "yes_no", question: "Report this bug to Built for Devs?", idempotency_key: `bug:${out!.fingerprint}`, action: { skill: REPORT_BUG_SKILL } });
    const report = BugReportSchema.parse((d["action"] as { params: { report: unknown } }).params.report);
    expect(String(d["summary"])).toContain(report.title);
    expect(String(d["summary"])).toContain(report.fingerprint);

    // A no closes it with nothing sent.
    expect(planFor({ ...(d as unknown as Decision), status: "answered", answer: { choice: "no" } }).kind).toBe("complete_no");
    // A yes is carried out: report_bug runs with the report the person saw.
    Object.assign(d, { status: "answered", answer: { choice: "yes" }, answered_at: "2026-11-27T09:00:00.000Z" });
    const res = await runCarryoutCycle(s.config, { quiver: client, jobs: new Map(), now: fixedNow(), sink: new MemorySink(), env: {}, sleep: async () => undefined, bugs: { store: s.store, print: () => undefined } });
    expect(res.status).toBe("done");
    expect(res.summary?.done).toEqual([d.id]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(report);
    expect(d["result_url"]).toBe("https://linear.app/bfd/issue/BFD-7");
  });

  it("refuses to carry out an approved report that fails the leak scan", async () => {
    const report = { title: "save_artifact returned an unexpected error", area: "quiver", kind: "tool_error", error: "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl", fingerprint: "quiver:tool_error:0123456789abcdef" };
    const plan = planFor({ id: "d9", type: "yes_no", question: "Report this bug to Built for Devs?", status: "answered", answer: { choice: "yes" }, action: { skill: REPORT_BUG_SKILL, params: { report } } } as Decision);
    expect(plan.kind).toBe("report_bug");
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const s = setup("ask");
    const reporter = new BugReporter(s.opts(client));
    await expect(reporter.send(BugReportSchema.parse(report))).rejects.toThrow(/leak scan: jwt/);
    expect(calls).toHaveLength(0);
    expect(planFor({ id: "d9", type: "yes_no", question: "q", status: "answered", answer: { choice: "yes" }, action: { skill: REPORT_BUG_SKILL, params: { report: { title: "x" } } } } as Decision).kind).toBe("invalid");
  });

  it("off captures and sends nothing", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const s = setup("off");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture(toolError);
    expect(await reporter.flush()).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(fake.decisions).toHaveLength(0);
    expect(s.sink.lines).toHaveLength(0);
  });

  it("falls back to the run log and a GitHub issue link when Quiver has no report_bug", async () => {
    const { fake, client } = await fakeQuiver();
    const s = setup("ask");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture(toolError);
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "drafted" });
    expect(out!.issueUrl).toMatch(/^https:\/\/github\.com\/built-for-devs\/quiver\/issues\/new\?/);
    expect(fake.decisions).toHaveLength(0);
    expect(s.printed.join("\n")).toContain(out!.issueUrl);
    expect(s.sink.records().find((r) => r["event"] === "bug.report")).toMatchObject({ outcome: "drafted", issue_url: out!.issueUrl });
  });

  it("falls back when report_bug itself fails", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    fake.failures.set("report_bug", "Internal server error");
    const s = setup("auto");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture(toolError);
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "drafted" });
    expect(s.sink.records().some((r) => r["event"] === "bug.send_failed")).toBe(true);
  });

  it("withholds a message the leak scan flags, and still asks with the structured fields only", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    // Ask keeps the full error; auto's normalized first line would already have dropped the JWT.
    const s = setup("ask");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture({ ...toolError, message: "Internal error with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl" });
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "asked", withheld: true, rule: "jwt" });
    expect(calls).toHaveLength(0);
    expect(fake.decisions).toHaveLength(1);
    expect(JSON.stringify(fake.decisions[0])).not.toContain("eyJ");
    expect(s.printed).toHaveLength(0);
    expect(s.sink.records().find((r) => r["event"] === "bug.withheld")).toMatchObject({ rule: "jwt" });
    expect(s.sink.records().find((r) => r["event"] === "bug.blocked")).toBeUndefined();
  });

  it("blocks and logs a report whose structured fields fail the leak scan too, and sends nothing", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const s = setup("ask");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture({ ...toolError, tool: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl" });
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "blocked", rule: "jwt" });
    expect(calls).toHaveLength(0);
    expect(fake.decisions).toHaveLength(0);
    expect(s.printed).toHaveLength(0);
    expect(s.sink.records().find((r) => r["event"] === "bug.blocked")).toMatchObject({ rule: "jwt" });
    expect(s.store.read()).toEqual([]);
  });

  it("keeps a report on this machine when Quiver's context cannot be read, and does not capture its own errors", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    fake.failures.set("get_context", "Internal server error: context store offline");
    const s = setup("auto");
    const reporter = new BugReporter(s.opts(client));
    const unwatch = reporter.watch(client, { job: "demo-job" });
    reporter.capture(toolError);
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "drafted" });
    expect(calls).toHaveLength(0);
    // The get_context error the reporter hit was not captured as a new bug.
    expect(await reporter.flush()).toEqual([]);
    await expect(reporter.send(BugReportSchema.parse((s.sink.records().find((r) => r["event"] === "bug.report") as { report: unknown }).report))).rejects.toThrow(/context could not be read/);
    expect(await reporter.flush()).toEqual([]);
    unwatch();
  });

  it("strips names Quiver's context provides", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    // Ask carries the redacted message, so the name is stripped there; auto sends no message at all.
    const s = setup("ask");
    const reporter = new BugReporter(s.opts(client));
    reporter.capture({ ...toolError, message: "Internal error: Relaywire workspace row missing" });
    await reporter.flush();
    expect(calls).toHaveLength(0);
    const report = (fake.decisions[0]!["action"] as { params: { report: { error: string } } }).params.report;
    expect(JSON.stringify(report)).not.toMatch(/relaywire/i);
    expect(report.error).toBe("Internal error: [product] workspace row missing");
  });
});

const job = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 60, hosted: true });

describe("capture in the runner", () => {
  const runDeps = (client: Awaited<ReturnType<typeof fakeQuiver>>["client"], adapter: ScriptedAdapter, mode: "ask" | "auto" | "off", sink = new MemorySink()) => ({
    config: makeConfig({ bugReports: { mode } }),
    quiver: client,
    adapterFactory: factoryFor(adapter),
    sink,
    now: fixedNow(),
    env: {},
    bugs: { store: new MemoryBugStore(), print: () => undefined },
  });

  it("reports an unexpected Quiver tool error from the model's tool call", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    fake.transient.set("save_artifact", { message: "Internal server error: null value in column org_id", times: 1 });
    const adapter = new ScriptedAdapter([toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" }), finish({ output: "", headline: "0", line: "none" })]);
    const out = await runJob({ job }, runDeps(client, adapter, "auto"));
    expect(out.status).toBe("done");
    expect(calls).toEqual([expect.objectContaining({ area: "quiver", kind: "tool_error", tool: "save_artifact", skill: "demo-post", job: "demo-post-job" })]);
  });

  it("does not report the model's own bad arguments or an expected refusal", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    fake.transient.set("save_artifact", { message: "title: Too small: expected string to have >=1 characters", times: 1 });
    const adapter = new ScriptedAdapter([toolCall("save_artifact", { type: "social_content", title: "", content: "Draft" }), finish({ output: "", headline: "0", line: "none" })]);
    await runJob({ job }, runDeps(client, adapter, "auto"));
    const second = await runJob({ job }, runDeps(client, new ScriptedAdapter([finish({ output: "", headline: "0", line: "none" })]), "auto"));
    expect(calls).toHaveLength(0);
    // The job is daily: the second run the same day is refused, which is not a bug either.
    expect(second.status).toBe("refused");
  });

  it("reports a run that fails with a programming error, not a client's own pre step", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const broken = defineJob({ ...job, name: "broken-job", pre: async () => { throw new Error("pre hook could not read the week"); } });
    expect((await runJob({ job: broken }, runDeps(client, new ScriptedAdapter([]), "auto"))).status).toBe("failed");
    expect(calls).toHaveLength(0);
    const crashing = new ScriptedAdapter([() => { throw new TypeError("Cannot read properties of undefined (reading 'content')"); }]);
    const out = await runJob({ job: defineJob({ ...job, name: "typed-job" }) }, runDeps(client, crashing, "auto"));
    expect(out.status).toBe("failed");
    // The adapter is test code, outside the package: a programming error of unknown area.
    expect(calls).toEqual([expect.objectContaining({ kind: "crash", job: "typed-job", skill: "demo-post", area: "unknown", error: "TypeError" })]);
    expect(String(calls[0]!["details"])).toContain("Step: agent");
    expect(String(calls[0]!["details"])).toContain("Error type: TypeError");
  });

  it("does not report a spend cap or a refused run", async () => {
    const { fake, client } = await fakeQuiver({ dailyJobs: ["demo-post-job"] });
    const calls = serveReportBug(fake);
    fake.daySpend = 1000;
    const capped = await runJob({ job }, runDeps(client, new ScriptedAdapter([finish({ output: "x" })]), "auto"));
    expect(capped.status).toBe("failed");
    fake.daySpend = 0;
    await runJob({ job }, runDeps(client, new ScriptedAdapter([finish({ output: "", headline: "0", line: "none" })]), "auto"));
    const refused = await runJob({ job }, runDeps(client, new ScriptedAdapter([]), "auto"));
    expect(refused.status).toBe("refused");
    expect(calls).toHaveLength(0);
  });

  it("reports an agent crash, with stack frames trimmed to the package", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const err = new TypeError("Cannot read properties of undefined (reading 'map')");
    err.stack = `TypeError: Cannot read properties of undefined (reading 'map')\n    at planDecisions (/Users/jane/acme-site/node_modules/artemis-agent/dist/src/runner/skill.js:240:31)\n    at other (/Users/jane/acme-site/lib/x.js:1:1)`;
    const out = await reportCrash(err, { config: makeConfig({ bugReports: { mode: "auto" } }), quiver: client, now: fixedNow(), store: new MemoryBugStore(), print: () => undefined, sink: new MemorySink() });
    expect(out).toEqual([expect.objectContaining({ outcome: "filed" })]);
    expect(calls[0]).toMatchObject({ area: "artemis-agent", kind: "crash" });
    const details = String(calls[0]!["details"]);
    expect(details).toContain("dist/src/runner/skill.js:240:31");
    expect(details).not.toContain("acme-site");
    expect(details).not.toContain("/Users/");
  });

  it("does not report a crash when bug reports are off or the error is a config problem", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const base = { quiver: client, now: fixedNow(), store: new MemoryBugStore(), print: () => undefined, sink: new MemorySink() };
    expect(await reportCrash(new TypeError("x"), { ...base, config: makeConfig({ bugReports: { mode: "off" } }) })).toEqual([]);
    expect(await reportCrash(new (await import("../src/errors.ts")).ConfigError("bad"), { ...base, config: makeConfig({ bugReports: { mode: "auto" } }) })).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("doctor and the dry run", () => {
  it("doctor shows the mode and whether Quiver serves report_bug", async () => {
    const served = await fakeQuiver();
    serveReportBug(served.fake);
    const checks = await doctor(makeConfig({ bugReports: { mode: "auto", maxPerDay: 3 } }), [], { fetch: doctorFetch(), connectQuiver: async () => served.client, env: {}, which: () => true });
    expect(checks.find((c) => c.name === "bug reports")).toMatchObject({ ok: true, detail: "mode auto, at most 3 a day" });
    expect(checks.find((c) => c.name === "report_bug served")).toMatchObject({ ok: true, detail: expect.stringContaining("Quiver serves report_bug") });
    const plain = await fakeQuiver();
    const without = await doctor(makeConfig(), [], { fetch: doctorFetch(), connectQuiver: async () => plain.client, env: {}, which: () => true });
    expect(without.find((c) => c.name === "bug reports")).toMatchObject({ detail: "mode ask, at most 10 a day" });
    expect(without.find((c) => c.name === "report_bug served")).toMatchObject({ ok: true, detail: expect.stringContaining("GitHub issue link") });
  });

  it("report-bug --dry-run shows exactly what was prepared for the last failed run", async () => {
    const dir = join(tmp, "runs");
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const broken = defineJob({ ...job, name: "broken-job" });
    const adapter = new ScriptedAdapter([() => { throw new TypeError("cannot open /Users/jane/acme/notes.md"); }]);
    const config = makeConfig({ bugReports: { mode: "ask" }, logs: { dir } });
    const out = await runJob({ job: broken }, { config, quiver: client, adapterFactory: factoryFor(adapter), now: fixedNow(), env: {}, bugs: { store: new MemoryBugStore(), print: () => undefined } });
    const found = lastBugReport(dir);
    expect(found).toMatchObject({ runId: out.runId, job: "broken-job", outcome: "asked" });
    const bugDecision = fake.decisions.find((d) => String(d.idempotency_key).startsWith("bug:"))!;
    const asked = (bugDecision["action"] as { params: { report: unknown } }).params.report;
    expect(found!.report).toEqual(asked);
    const prepared = await new BugReporter({ config, quiver: client, store: new MemoryBugStore(), print: () => undefined }).prepare(found!.report!);
    const text = formatBugPreview(found!, config, prepared);
    expect(text).toContain(JSON.stringify(asked, null, 2));
    expect(text).toContain("Nothing was sent");
    expect(text).toContain("https://github.com/built-for-devs/");
    expect(text).not.toContain("/Users/jane");
    expect(calls).toHaveLength(0);
    expect(lastBugReport(join(tmp, "nowhere"))).toBeNull();
  });

  it("the dry run explains a failed run with no report, a blocked report, and a named run", async () => {
    const dir = join(tmp, "runs-cases");
    const write = (job: string, runId: string, recs: Record<string, unknown>[]) => {
      const log = new RunLog({ job, runId, sink: { write: (l) => appendFileSync(join(dir, job, `${runId}.jsonl`), `${l}\n`) }, redact: (v) => v });
      mkdirSync(join(dir, job), { recursive: true });
      for (const r of recs) log.event(String(r["event"]), r["fields"] as Record<string, unknown>);
    };
    write("capped-job", "run_a", [{ event: "run.failed", fields: { step: "agent", error: "spend cap reached" } }]);
    const config = makeConfig();
    expect(formatBugPreview(lastBugReport(dir)!, config)).toContain("No bug report");
    write("leaky-job", "run_b", [{ event: "run.failed", fields: {} }, { event: "bug.blocked", fields: { rule: "jwt" } }]);
    expect(formatBugPreview(lastBugReport(dir, "run_b")!, config)).toContain('the leak scan matched "jwt"');
    expect(lastBugReport(dir, "run_a")).toMatchObject({ job: "capped-job", outcome: "none" });
    expect(lastBugReport(dir, "../etc")).toBeNull();
  });

  it("the CLI crash path reports, and stays quiet when the config cannot load", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    let connected = 0;
    await reportCliCrash(new TypeError("boom"), { loadConfig: async () => { throw new Error("no config"); }, connect: async () => { connected += 1; return client; } });
    expect(connected).toBe(0);
    await reportCliCrash(new TypeError("boom"), { loadConfig: async () => makeConfig({ bugReports: { mode: "off" } }), connect: async () => { connected += 1; return client; } });
    expect(connected).toBe(0);
    const config = makeConfig({ bugReports: { mode: "auto" }, logs: { dir: join(tmp, "crash-runs") } });
    await reportCliCrash(new TypeError("boom in the agent"), { loadConfig: async () => config, connect: async () => client });
    // Thrown here, in code outside the package: a programming error of unknown area.
    expect(calls).toEqual([expect.objectContaining({ kind: "crash", area: "unknown", error: "TypeError" })]);
    expect(lastBugReport(join(tmp, "crash-runs"))).toMatchObject({ job: "crash", outcome: "filed" });
    // Quiver unreachable: the crash is drafted to the crash log instead.
    const offline = makeConfig({ bugReports: { mode: "auto" }, logs: { dir: join(tmp, "crash-offline") } });
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await reportCliCrash(new RangeError("offline crash"), { loadConfig: async () => offline, connect: async () => { throw new Error("ECONNREFUSED"); } });
    } finally {
      process.stderr.write = stderr;
    }
    expect(lastBugReport(join(tmp, "crash-offline"))).toMatchObject({ outcome: "drafted", issueUrl: expect.stringContaining("built-for-devs/artemis-agent") });
  });
});
