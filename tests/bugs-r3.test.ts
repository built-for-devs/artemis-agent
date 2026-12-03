// Round 3 of the PR #11 security review, through the public redact, scan and BugReporter paths.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classify } from "../src/bugs/classify.ts";
import { BugReportSchema } from "../src/bugs/contract.ts";
import { normalizeError } from "../src/bugs/fingerprint.ts";
import { createRedaction, domainsFrom, MAX_REDACT_INPUT, namesFrom } from "../src/bugs/redact.ts";
import { BugReporter } from "../src/bugs/reporter.ts";
import { FileBugStore, MemoryBugStore } from "../src/bugs/store.ts";
import type { FakeQuiver } from "../src/eval/fake-quiver.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { ATTACK_CONFIG, ATTACK_CONTEXT } from "./fixtures/bug-attacks.ts";
import { PATHOLOGICAL, R3_ATTACKS, R3_CONTEXT_EXTRA } from "./fixtures/bug-attacks-r3.ts";
import { fakeQuiver, fixedNow, makeConfig, ROOT } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "artemis-bug-r3-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const context = { ...ATTACK_CONTEXT, ...R3_CONTEXT_EXTRA };
const config = makeConfig(ATTACK_CONFIG);
const r = createRedaction({ config, names: namesFrom(config, context), domains: domainsFrom(config, context), home: "/Users/jane" });

describe("round 3 attack strings", () => {
  it.each(R3_ATTACKS.map((a) => [a.id, a] as const))("%s", (_id, attack) => {
    const out = r.redact(attack.input);
    for (const leak of attack.leaks) expect(out).not.toContain(leak);
    for (const keep of attack.keep ?? []) expect(out).toContain(keep);
    expect(r.scan(out)).toBeNull();
  });

  it("scans for a PEM header before anything else", () => {
    expect(r.scan("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\n-----END OPENSSH PRIVATE KEY-----")).toEqual({ rule: "pem block" });
    expect(r.scan("-----BEGIN CERTIFICATE-----")).toEqual({ rule: "pem block" });
  });
});

describe("ReDoS", () => {
  it.each(Object.entries(PATHOLOGICAL))("16 KB of %s redacts and scans in under 100 ms", (_name, input) => {
    r.redact("warm up");
    const t0 = performance.now();
    r.redact(input);
    const t1 = performance.now();
    r.scan(input);
    const t2 = performance.now();
    expect(t1 - t0).toBeLessThan(100);
    expect(t2 - t1).toBeLessThan(100);
  });

  it("clamps input to 16 KB before redacting and scanning", () => {
    expect(MAX_REDACT_INPUT).toBe(16 * 1024);
    const huge = "x ".repeat(100_000);
    expect(r.redact(huge).length).toBeLessThanOrEqual(MAX_REDACT_INPUT + 64);
    const t0 = performance.now();
    r.scan("a.".repeat(100_000));
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("a reporter flush with a huge pathological error stays fast", async () => {
    const { client } = await fakeQuiver();
    const reporter = new BugReporter({ config: makeConfig({ ...ATTACK_CONFIG, bugReports: { mode: "ask" } }), quiver: client, store: new MemoryBugStore(), print: () => undefined, now: fixedNow() });
    reporter.capture({ source: "tool_error", tool: "save_artifact", message: `Internal error ${"a-".repeat(100_000)}`, via: "code" });
    const t0 = performance.now();
    await reporter.flush();
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

function serveReportBug(fake: FakeQuiver): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  fake.tools["report_bug"] = { description: "File a bug.", handler: (a) => (calls.push(a), { status: "filed" }) };
  return calls;
}

describe("auto mode never sends the message", () => {
  it("a tool error sends its type, its code, the names and the fingerprint only", async () => {
    const { fake, client } = await fakeQuiver();
    fake.ws.context = structuredClone(context);
    const calls = serveReportBug(fake);
    const reporter = new BugReporter({ config: makeConfig({ ...ATTACK_CONFIG, bugReports: { mode: "auto" } }), quiver: client, store: new MemoryBugStore(), print: () => undefined, now: fixedNow() });
    reporter.capture({ source: "tool_error", tool: "save_artifact", message: '{"code":"internal_error","message":"row for 「Initech」 said ‘it’s fine’ Internal error"}', via: "code", skill: "demo-post", job: "demo-job" });
    await reporter.flush();
    const sent = BugReportSchema.parse(calls[0]);
    expect(sent.error).toBe("tool_error internal_error");
    expect(sent.title).toBe("save_artifact returned an unexpected error: tool_error internal_error");
    expect(sent.details).toBe("Source: agent code\nError type: tool_error\nCode: internal_error");
    expect(sent).toMatchObject({ tool: "save_artifact", skill: "demo-post", job: "demo-job" });
    expect(JSON.stringify(sent)).not.toMatch(/initech|fine|row for|message/i);
  });

  it("a run failure sends its error class and code, never the message", async () => {
    const { fake, client } = await fakeQuiver();
    fake.ws.context = structuredClone(context);
    const calls = serveReportBug(fake);
    const reporter = new BugReporter({ config: makeConfig({ ...ATTACK_CONFIG, bugReports: { mode: "auto" } }), quiver: client, store: new MemoryBugStore(), print: () => undefined, now: fixedNow() });
    const err = Object.assign(new TypeError("The \"path\" argument must be of type string. Received «Soylent secret»"), {
      code: "ERR_INVALID_ARG_TYPE",
      stack: "TypeError: x\n    at load (/srv/app/node_modules/artemis-agent/dist/src/jobs.js:9:9)",
    });
    reporter.capture({ source: "run_failed", step: "start", error: err, job: "demo-job", skill: "demo-post" });
    await reporter.flush();
    const sent = BugReportSchema.parse(calls[0]);
    expect(sent.error).toBe("TypeError ERR_INVALID_ARG_TYPE");
    expect(sent.details).toBe("Step: start\nError type: TypeError\nCode: ERR_INVALID_ARG_TYPE\nStack:\nat load (dist/src/jobs.js:9:9)");
    expect(JSON.stringify(sent)).not.toMatch(/soylent|path|argument|received/i);
  });
});

describe("fingerprints normalize every quote style", () => {
  it("smart, single, guillemet, CJK, backtick and apostrophe-bearing quotes all become one value", () => {
    const variants = ['title "a" too long', "title 'it's b' too long", "title “c” too long", "title ‘d’ too long", "title «e» too long", "title 「f」 too long", "title `g` too long"];
    const normalized = new Set(variants.map(normalizeError));
    expect(normalized.size).toBe(1);
  });
});

describe("fallback footer", () => {
  it("says context names were not stripped when the context was unusable", async () => {
    const { fake, client } = await fakeQuiver();
    fake.ws.context = { id: "ctx_1" } as typeof fake.ws.context;
    const printed: string[] = [];
    const sink = new MemorySink();
    const reporter = new BugReporter({ config: makeConfig({ ...ATTACK_CONFIG, bugReports: { mode: "ask" } }), quiver: client, log: () => new RunLog({ job: "j", runId: "r", sink, redact: (v) => v }), store: new MemoryBugStore(), print: (l) => printed.push(l), now: fixedNow() });
    reporter.capture({ source: "tool_error", tool: "save_artifact", message: "Internal error", via: "code" });
    const [out] = await reporter.flush();
    const body = new URL(out!.issueUrl!).searchParams.get("body")!;
    expect(body).toContain("Names from Quiver's context were not stripped");
    expect(body).toContain("Review it before you file it");
    expect(printed.join("\n")).toContain("names from Quiver's context were not stripped");
  });
});

describe("lock steal", () => {
  it("takes over a stale lock only when its holder is gone and it did not change", () => {
    const path = join(tmp, "steal", "bug-reports.json");
    const store = new FileBugStore(path, { lockWaitMs: 50 });
    store.update((recs) => recs);
    const old = new Date(Date.now() - 120_000);
    // Old, but its holder (this process) is alive: not stolen.
    writeFileSync(`${path}.lock`, `${process.pid}:live`);
    utimesSync(`${path}.lock`, old, old);
    expect(() => store.update((recs) => recs)).toThrow(/locked/);
    // Old and its holder is gone: taken over.
    writeFileSync(`${path}.lock`, "2147483646:gone");
    utimesSync(`${path}.lock`, old, old);
    store.update((recs) => [...recs, { fingerprint: "x-fingerprint", at: "2026-11-27T10:00:00.000Z", outcome: "filed" }]);
    expect(store.read()).toHaveLength(1);
  });
});

describe("client TypeErrors", () => {
  const at = (path: string) => Object.assign(new TypeError("x is not a function"), { stack: `TypeError: x is not a function\n    at f (${path}:1:1)\n    at g (${join(ROOT, "src", "runner", "index.ts")}:1:1)` });
  it("are classified by their top frame: the client repo is unknown, the package is artemis-agent", () => {
    expect(classify({ source: "run_failed", step: "agent", error: at("/srv/app/jobs/weekly.ts") })).toMatchObject({ area: "unknown", kind: "crash" });
    expect(classify({ source: "crash", error: at("/srv/app/artemis.config.ts") })).toMatchObject({ area: "unknown" });
    expect(classify({ source: "run_failed", step: "agent", error: at("/srv/app/node_modules/artemis-agent/dist/src/runner/loop.js") })).toMatchObject({ area: "artemis-agent" });
  });
});

describe("crash path with a pathological message", () => {
  it("exits 1 well within the report timeout", () => {
    const script = join(tmp, "crash-redos.ts");
    writeFileSync(
      script,
      `import { handleCliCrash } from ${JSON.stringify(join(ROOT, "src", "bugs", "crash.ts"))};\n` +
        `import { parseConfig } from ${JSON.stringify(join(ROOT, "src", "config.ts"))};\n` +
        `const config = parseConfig({ quiver: { url: "https://q.test/api/mcp", key: "qk_test_123456" }, models: { keys: { anthropic: "sk-ant-test-0000000000" } }, bugReports: { mode: "auto" }, logs: { dir: ${JSON.stringify(join(tmp, "crash-runs"))} } });\n` +
        `void handleCliCrash(new TypeError("boom " + "a-".repeat(200000)), { loadConfig: async () => config, connect: async () => { throw new Error("offline"); } });\n`,
    );
    const t0 = Date.now();
    const res = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { encoding: "utf8", timeout: 30_000 });
    expect(res.status).toBe(1);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});
