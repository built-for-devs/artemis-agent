// The PR #11 security review: every attack string, and each finding, as a test.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classify } from "../src/bugs/classify.ts";
import { BugReportSchema, type BugReport } from "../src/bugs/contract.ts";
import { issueBody, newIssueUrl } from "../src/bugs/fallback.ts";
import { fingerprintOf, normalizeError } from "../src/bugs/fingerprint.ts";
import { createRedaction, domainsFrom, namesFrom, STRIPPED } from "../src/bugs/redact.ts";
import { BugReporter } from "../src/bugs/reporter.ts";
import { FileBugStore, MemoryBugStore } from "../src/bugs/store.ts";
import { formatBugPreview, sendBugReport } from "../src/commands/report-bug.ts";
import type { FakeQuiver } from "../src/eval/fake-quiver.ts";
import { StepError } from "../src/runner/skill.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { ATTACK_CONFIG, ATTACK_CONTEXT, ATTACKS, stripeShaped } from "./fixtures/bug-attacks.ts";
import { fakeQuiver, fixedNow, makeConfig, ROOT } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "artemis-bugsec-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const config = makeConfig(ATTACK_CONFIG);
const r = createRedaction({ config, names: namesFrom(config, ATTACK_CONTEXT), domains: domainsFrom(config, ATTACK_CONTEXT), home: "/Users/jane" });

describe("attack strings", () => {
  it.each(ATTACKS.map((a) => [a.id, a] as const))("%s", (_id, attack) => {
    const out = r.redact(attack.input);
    for (const leak of attack.leaks) expect(out).not.toContain(leak);
    for (const keep of attack.keep ?? []) expect(out).toContain(keep);
    // Nothing the redactor leaves behind trips the leak scan.
    expect(r.scan(out)).toBeNull();
  });

  it("the leak scan flags the raw secret-shaped attacks on its own", () => {
    for (const raw of [stripeShaped("sk", "live", "51HxAbCdEfGhIjKlMnOpQrSt"), "?client_secret=s3cr3tvalue", "OPENAI_API_KEY=abcd1234", "Cookie: sid=abc123", "10.1.2.3", "+1 (415) 555-0132", "db1.corp.acme.net", "status.relaywire.io", "Hookstack", "C:\\Users\\Jane Doe\\x"]) {
      expect(r.scan(raw), raw).not.toBeNull();
    }
  });

  it("walks the whole context for names and domains, and skips generic repo names", () => {
    const names = namesFrom(config, ATTACK_CONTEXT).map((n) => n.toLowerCase());
    expect(names).toEqual(expect.arrayContaining(["hookstack", "pipewell", "northwind traders", "globex corporation", "relaywire", "rocketship-site"]));
    for (const generic of ["agent", "web-app", "app", "webhook infrastructure"]) expect(names).not.toContain(generic);
  });
});

describe("fingerprint", () => {
  it("ignores quoted and echoed content", () => {
    expect(normalizeError("title 'Acme Q3 plan' too long")).toBe(normalizeError('title "something else entirely" too long'));
    const base = { area: "quiver" as const, kind: "tool_error" as const, tool: "save_artifact", subject: "s" };
    expect(fingerprintOf({ ...base, error: "audience `vp-a` unknown" })).toBe(fingerprintOf({ ...base, error: "audience `cto-b` unknown" }));
  });
});

function serveReportBug(fake: FakeQuiver): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  fake.tools["report_bug"] = { description: "File a bug.", handler: (a) => (calls.push(a), { status: "filed", issue_url: "https://linear.app/bfd/issue/BFD-9" }) };
  return calls;
}

function reporterFor(client: Awaited<ReturnType<typeof fakeQuiver>>["client"], mode: "ask" | "auto", extra: Record<string, unknown> = {}, fake?: FakeQuiver) {
  // The client the attacks are about is the one Quiver's context describes.
  if (fake) fake.ws.context = structuredClone(ATTACK_CONTEXT);
  const sink = new MemorySink();
  const log = new RunLog({ job: "j", runId: "run_1", sink, redact: (v) => v });
  const printed: string[] = [];
  const reporter = new BugReporter({ config: makeConfig({ ...ATTACK_CONFIG, bugReports: { mode } }), quiver: client, log: () => log, now: fixedNow(), store: new MemoryBugStore(), print: (l) => printed.push(l), home: "/Users/jane", ...extra });
  return { reporter, sink, printed };
}

const multiLine = {
  source: "run_failed" as const,
  step: "agent",
  job: "j",
  skill: "s",
  error: new StepError("agent", Object.assign(new TypeError("Cannot read properties of undefined (reading 'title') at row 42\nsecond line with customer text: hello from Globex"), {
    stack: "TypeError: x\n    at planDecisions (/srv/app/node_modules/artemis-agent/dist/src/runner/skill.js:240:31)\n    at userThing (/srv/app/jobs/mine.js:1:1)",
  })),
};

describe("auto mode sends only structured fields", () => {
  it("first line of the error, normalized, the error type and package frames; no free-form details", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const { reporter } = reporterFor(client, "auto", {}, fake);
    reporter.capture(multiLine);
    await reporter.flush();
    const sent = BugReportSchema.parse(calls[0]);
    expect(sent.error).toBe(normalizeError("Cannot read properties of undefined (reading [value]) at row 42"));
    expect(sent.error).not.toContain("second line");
    expect(sent.details).toBe("Step: agent\nError type: TypeError\nStack:\nat planDecisions (dist/src/runner/skill.js:240:31)");
    expect(JSON.stringify(sent)).not.toMatch(/globex|hello from|mine\.js|\/srv/i);
  });

  it("ask carries the redacted full error for a person to approve", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    const { reporter } = reporterFor(client, "ask", {}, fake);
    reporter.capture(multiLine);
    await reporter.flush();
    const report = BugReportSchema.parse((fake.decisions[0]!["action"] as { params: { report: unknown } }).params.report);
    expect(report.error).toContain("second line with customer text");
    expect(report.error).not.toContain("Globex");
  });
});

describe("unusable context", () => {
  it("keeps the report local when the context loads but yields no names", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    fake.ws.context = { id: "ctx_1", version: 1 } as typeof fake.ws.context;
    const { reporter, sink } = reporterFor(client, "auto");
    reporter.capture(multiLine);
    const [out] = await reporter.flush();
    expect(out).toMatchObject({ outcome: "drafted" });
    expect(calls).toHaveLength(0);
    expect(sink.records().some((r) => r["event"] === "bug.context_unusable")).toBe(true);
  });
});

describe("one bad draft does not stop the rest", () => {
  it("drops only the draft that fails to build", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const { reporter, sink } = reporterFor(client, "auto", {
      makeRedaction: (input: Parameters<typeof createRedaction>[0]) => {
        const real = createRedaction(input);
        return { ...real, redact: (t: string) => (t.includes("BOOM") ? (() => { throw new Error("bad draft"); })() : real.redact(t)) };
      },
    });
    reporter.capture({ source: "tool_error", tool: "save_artifact", message: "Internal error BOOM", via: "code" });
    reporter.capture({ source: "tool_error", tool: "update_artifact", message: "Internal error fine", via: "code" });
    const out = await reporter.flush();
    expect(out.map((o) => o.outcome)).toEqual(["filed"]);
    expect(calls).toHaveLength(1);
    expect(sink.records().some((r) => r["event"] === "bug.build_failed")).toBe(true);
  });
});

describe("dry run matches the send byte for byte", () => {
  it("prints the payload report_bug receives, after the same redaction and scan", async () => {
    const { fake, client } = await fakeQuiver();
    const calls = serveReportBug(fake);
    const cfg = makeConfig({ ...ATTACK_CONFIG, bugReports: { mode: "ask" } });
    // A logged report as an older version might have written it: still holding a competitor name.
    const logged: BugReport = { title: "save_artifact returned an unexpected error", area: "quiver", kind: "tool_error", tool: "save_artifact", error: "Hookstack row missing", fingerprint: "quiver:tool_error:0123456789abcdef" };
    const found = { path: "x", runId: "run_1", job: "j", ts: "t", outcome: "asked", report: logged };
    const reporter = new BugReporter({ config: cfg, quiver: client, store: new MemoryBugStore(), print: () => undefined });
    const prepared = await reporter.prepare(logged);
    const preview = formatBugPreview(found, cfg, prepared);
    const sent = await sendBugReport(found, reporter);
    expect(sent).toMatchObject({ ok: true });
    expect(preview).toContain(JSON.stringify(calls[0], null, 2));
    expect(preview).not.toContain("Hookstack");
  });

  it("prints blocked: <rule> when the scan would stop the send", async () => {
    const { client } = await fakeQuiver();
    const cfg = makeConfig({ ...ATTACK_CONFIG });
    const logged: BugReport = { title: "save_artifact returned an unexpected error", area: "quiver", kind: "tool_error", error: "AKIAIOSFODNN7EXAMPLE", fingerprint: "quiver:tool_error:0123456789abcdef" };
    const reporter = new BugReporter({ config: cfg, quiver: client, store: new MemoryBugStore(), print: () => undefined });
    const prepared = await reporter.prepare(logged);
    expect(formatBugPreview({ path: "x", runId: "r", job: "j", ts: "t", outcome: "asked", report: logged }, cfg, prepared)).toContain("blocked: aws key");
  });

  it("a failed send is a clear, non-crash result", async () => {
    const { fake, client } = await fakeQuiver();
    serveReportBug(fake);
    fake.failures.set("report_bug", "Internal server error");
    const reporter = new BugReporter({ config: makeConfig({ ...ATTACK_CONFIG }), quiver: client, store: new MemoryBugStore(), print: () => undefined });
    const logged: BugReport = { title: "save_artifact returned an unexpected error", area: "quiver", kind: "tool_error", error: "x happened", fingerprint: "quiver:tool_error:0123456789abcdef" };
    const res = await sendBugReport({ path: "x", runId: "r", job: "j", ts: "t", outcome: "asked", report: logged }, reporter);
    expect(res).toEqual({ ok: false, message: expect.stringContaining("not sent: report_bug: Internal server error") });
  });
});

describe("local environment errors are not product bugs", () => {
  const sys = (code: string) => Object.assign(new Error(`${code}: something`), { code });
  it("exempts system, filesystem, JSON and plain user errors", () => {
    for (const err of [sys("ENOENT"), sys("EACCES"), sys("EADDRINUSE"), sys("EPIPE")]) {
      expect(classify({ source: "run_failed", step: "agent", error: err })).toBeNull();
      expect(classify({ source: "crash", error: err })).toBeNull();
    }
    expect(classify({ source: "run_failed", step: "pre", error: new StepError("pre", new SyntaxError("Unexpected token } in JSON at position 4")) })).toBeNull();
    expect(classify({ source: "run_failed", step: "pre", error: new StepError("pre", new Error("my job broke")) })).toBeNull();
    expect(classify({ source: "crash", error: Object.assign(new Error("user module broke"), { stack: "Error: user module broke\n    at x (/srv/app/artemis.config.ts:3:9)" }) })).toBeNull();
  });

  it("reports programming errors and errors thrown inside the package", () => {
    expect(classify({ source: "run_failed", step: "agent", error: new TypeError("x is not a function") })).toMatchObject({ kind: "crash" });
    const inside = Object.assign(new Error("planned decision lost its key"), { stack: `Error: planned decision lost its key\n    at planDecisions (${join(ROOT, "src", "runner", "skill.ts")}:240:31)` });
    expect(classify({ source: "run_failed", step: "decisions", error: inside })).toMatchObject({ area: "artemis-agent", kind: "run_failed" });
    const installed = Object.assign(new Error("lost"), { stack: "Error: lost\n    at f (/srv/app/node_modules/artemis-agent/dist/src/carryout/index.js:9:9)" });
    expect(classify({ source: "crash", error: installed })).toMatchObject({ kind: "crash" });
  });
});

describe("local store locking", () => {
  it("holds a lock while it updates, clears a stale one, and gives up on a live one", () => {
    const path = join(tmp, "lock", "bug-reports.json");
    const store = new FileBugStore(path, { lockWaitMs: 50 });
    store.update((recs) => [...recs, { fingerprint: "a-fingerprint", at: "2026-11-27T10:00:00.000Z", outcome: "filed" }]);
    writeFileSync(`${path}.lock`, "999999");
    expect(() => store.update((recs) => recs)).toThrow(/locked/);
    const old = new Date(Date.now() - 120_000);
    utimesSync(`${path}.lock`, old, old);
    store.update((recs) => [...recs, { fingerprint: "b-fingerprint", at: "2026-11-27T10:00:00.000Z", outcome: "filed" }]);
    expect(store.read().map((r) => r.fingerprint)).toEqual(["a-fingerprint", "b-fingerprint"]);
  });
});

describe("fallback link", () => {
  it("lists exactly what is stripped and closes its code fences when cut", () => {
    const report: BugReport = { title: "save_artifact returned an unexpected error", area: "quiver", kind: "tool_error", error: "e".repeat(4000), details: "d".repeat(8000), fingerprint: "quiver:tool_error:0123456789abcdef" };
    expect(issueBody(report)).toContain(STRIPPED);
    const body = new URL(newIssueUrl(report)).searchParams.get("body")!;
    expect((body.match(/```/g) ?? []).length % 2).toBe(0);
    expect(body).toContain("quiver:tool_error:0123456789abcdef");
  });
});

describe("CLI crash exit code", () => {
  it("exits 1 even when the event loop drains while the report is pending", () => {
    const script = join(tmp, "drain.ts");
    writeFileSync(
      script,
      `import { handleCliCrash } from ${JSON.stringify(join(ROOT, "src", "bugs", "crash.ts"))};\n` +
        // loadConfig never settles and holds no handle: the loop drains mid-report.
        `void handleCliCrash(new TypeError("boom"), { loadConfig: () => new Promise(() => {}), connect: async () => { throw new Error("no"); } });\n`,
    );
    const res = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { encoding: "utf8", timeout: 20_000 });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("boom");
  });
});
