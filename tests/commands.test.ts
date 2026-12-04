import { mkdirSync, mkdtempSync, utimesSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TregClient, TREG_PATHS } from "../src/adapters/treg/index.ts";
import { doctor, doctorExitCode, formatChecks, LEGEND } from "../src/commands/doctor.ts";
import { findRunLog, followLog, formatLine, printLog } from "../src/commands/logs.ts";
import { buildReport, formatReport, summarise } from "../src/commands/report.ts";
import { AuthError, RateLimitError } from "../src/errors.ts";
import { defineJob } from "../src/job.ts";
import type { Decision } from "../src/quiver/client.ts";
import { hasDisk, JsonLineSpanExporter, runLogPath, sendTestSpan, startTelemetry, telemetryMode } from "../src/telemetry/index.ts";
import { fileSink, MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { pruneRuns } from "../src/telemetry/prune.ts";
import { createRedactor } from "../src/gateway/redact.ts";
import { ExportResultCode } from "@opentelemetry/core";
import { agentQuiver, CATALOG, doctorFetch, fakeQuiver, makeConfig } from "./helpers.ts";

const job = defineJob({ name: "demo", skill: "demo-post", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec: 60, hosted: true });
const missingSkillJob = defineJob({ name: "ghost", skill: "ghost-skill", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec: 60, hosted: true });

describe("doctor", () => {
  it("reports the key kind, tools, models, Treg paths, skills, host and telemetry, and resumes jobs paused for a passing service", async () => {
    const { client, fake } = await agentQuiver();
    fake.paused.set("weekly-report", "auth treg");
    fake.paused.set("listening", "auth github");
    const config = makeConfig({ treg: { token: "treg_token_123" }, connectors: { github: "ghp_123456789012345678901234", linkedin: "li_123456" } });
    const fetch = async (url: string) => {
      if (url.startsWith("https://treg.to/")) return url.includes("ai_mode") ? new Response("", { status: 404, headers: { "x-treg-error": "1" } }) : new Response("{}", { status: 200 });
      return new Response("bad", { status: 401 });
    };
    const checks = await doctor(config, [job, missingSkillJob], { connectQuiver: async () => client, fetch: doctorFetch(fetch), env: {}, which: () => true });
    const by = (name: string) => checks.find((c) => c.name.includes(name))!;
    expect(checks.find((c) => c.service === "quiver")).toMatchObject({ name: "key", level: "ok", detail: expect.stringContaining("Agent MCP key") });
    expect(by("tools the jobs need")).toMatchObject({ level: "ok" });
    expect(by(TREG_PATHS.googleOrganic).ok).toBe(true);
    expect(by(TREG_PATHS.googleAiMode)).toMatchObject({ ok: false, level: "warn", detail: expect.stringContaining("not in Treg's catalog") });
    // No loaded job reads repos, so a rejected GitHub token is a warning.
    expect(by("token accepted")).toMatchObject({ service: "github", ok: false, level: "warn" });
    expect(by("author URN")).toMatchObject({ ok: false, level: "warn" });
    expect(by("job skills")).toMatchObject({ level: "fail", detail: expect.stringContaining("ghost → ghost-skill") });
    expect(checks.find((c) => c.service === "telemetry")!.detail).toContain("runs");
    // treg has a failing path, github failed: neither job resumes.
    expect(fake.paused.size).toBe(2);
    const text = formatChecks(checks);
    expect(text.split("\n")[0]).toBe(LEGEND);
    expect(text).toMatch(/\nok {3}config/);
    expect(text).toMatch(/\nWARN treg/);
    expect(text).toMatch(/\nFAIL skills/);
    expect(text).not.toMatch(/Part 1/);
    expect(doctorExitCode(checks)).toBe(1);
  });

  it("resumes a job when its service passes, and reports OTLP and a missing read tool as a warning", async () => {
    const { client, fake } = await agentQuiver();
    fake.paused.set("weekly-report", "auth anthropic");
    delete fake.tools["get_aeo_history"];
    const checks = await doctor(makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, draft: "unpriced" } }), [job], {
      connectQuiver: async () => client,
      fetch: doctorFetch(),
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.test" },
      which: () => false,
      testSpan: async () => ({ ok: true }),
    });
    expect(checks.find((c) => c.name === "tools the jobs read")).toMatchObject({ level: "warn", detail: expect.stringContaining("get_aeo_history") });
    expect(checks.find((c) => c.name.includes("draft model"))).toMatchObject({ level: "fail" });
    // anthropic has a failing check (unpriced draft model), so it stays paused.
    expect(fake.paused.has("weekly-report")).toBe(true);
    expect(checks.find((c) => c.service === "telemetry")!.ok).toBe(true);
    expect(checks.find((c) => c.service === "host")).toMatchObject({ level: "warn", detail: expect.stringContaining("only needed for local schedules") });

    const second = await agentQuiver();
    second.fake.paused.set("weekly-report", "auth anthropic");
    const ok = await doctor(makeConfig(), [job], { fetch: doctorFetch(), connectQuiver: async () => second.client, env: {}, which: () => true });
    expect(second.fake.paused.size).toBe(0);
    expect(ok.find((c) => c.name === "resumed weekly-report")).toBeTruthy();
    expect(doctorExitCode(ok)).toBe(0);
  });

  it("resumes a paused carry-out connector only once doctor has verified its key", async () => {
    const { client, fake } = await agentQuiver();
    fake.paused.set("carryout-x", "auth x");
    fake.paused.set("carryout-email", "auth email");
    const config = makeConfig({ connectors: { x: "x_token_123456", email: "re_123456789012345678", emailFrom: "team@relaywire.dev" } });
    const fetch = async (url: string) => (url === "https://api.x.com/2/users/me" ? Response.json({ data: { id: "1" } }) : new Response("bad", { status: 401 }));
    const checks = await doctor(config, [], { connectQuiver: async () => client, fetch: doctorFetch(fetch), env: {}, which: () => true });
    expect(checks.find((c) => c.service === "x" && c.name === "token accepted")!.ok).toBe(true);
    expect(fake.paused.has("carryout-x")).toBe(false);
    expect(fake.paused.has("carryout-email")).toBe(true);
    expect(checks.find((c) => c.name === "carryout-email still paused")).toMatchObject({ ok: false, level: "warn" });

    const bad = await agentQuiver();
    bad.fake.paused.set("carryout-x", "auth x");
    await doctor(config, [], { connectQuiver: async () => bad.client, fetch: doctorFetch(async () => new Response("bad", { status: 401 })), env: {}, which: () => true });
    expect(bad.fake.paused.has("carryout-x")).toBe(true);
  });

  it("checks job skills through list_skills, or the local catalog ARTEMIS_SKILLS_DIR names", async () => {
    const { client } = await agentQuiver();
    const viaQuiver = await doctor(makeConfig(), [job], { fetch: doctorFetch(), connectQuiver: async () => client, env: {}, which: () => true });
    expect(viaQuiver.find((c) => c.name === "skill tools listed")).toMatchObject({ ok: true });
    expect(viaQuiver.find((c) => c.name === "job skills in Quiver")).toMatchObject({ ok: true, detail: "2 skills, catalog 0.9.0" });
    const stripped = await agentQuiver();
    delete stripped.fake.tools["get_skill"];
    const noTool = await doctor(makeConfig(), [job], { fetch: doctorFetch(), connectQuiver: async () => stripped.client, env: {}, which: () => true });
    expect(noTool.find((c) => c.name === "skill tools listed")).toMatchObject({ level: "fail", detail: expect.stringContaining("missing: get_skill") });
    const offline = await doctor(makeConfig(), [job], { fetch: doctorFetch(), connectQuiver: async () => Promise.reject(new Error("ECONNREFUSED")), env: { ARTEMIS_SKILLS_DIR: CATALOG }, which: () => true });
    expect(offline.find((c) => c.name === "job skills in the local catalog")).toMatchObject({ ok: true });
    const badDir = await doctor(makeConfig(), [job], { fetch: doctorFetch(), connectQuiver: async () => Promise.reject(new Error("ECONNREFUSED")), env: { ARTEMIS_SKILLS_DIR: "/nope" }, which: () => true });
    expect(badDir.find((c) => c.name === "catalog listed")).toMatchObject({ level: "fail" });
  });

  it("reports an unreachable Quiver", async () => {
    const checks = await doctor(makeConfig(), [], { fetch: doctorFetch(), connectQuiver: async () => Promise.reject(new Error("ECONNREFUSED")), env: {}, which: () => true });
    expect(checks.find((c) => c.service === "quiver")).toMatchObject({ level: "fail", detail: expect.stringContaining("Can't reach Quiver") });
    expect(checks.find((c) => c.service === "skills")!.ok).toBe(false);
  });
});

describe("report", () => {
  it("computes agreement per skill, lowest scores and spend", async () => {
    const rows = [
      { id: "1", type: "yes_no", question: "", status: "done", created_by: "artemis:content-draft", recommend: "yes", answer: { choice: "yes" }, score: 8 },
      { id: "2", type: "yes_no", question: "", status: "done", created_by: "artemis:content-draft", recommend: "yes", answer: { choice: false }, score: 6 },
      { id: "3", type: "pick_one", question: "", status: "answered", created_by: "artemis:positioning-memo", recommend: "B", answer: { choice: "b" }, score: 4 },
    ] as Decision[];
    expect(summarise(rows)).toEqual([
      { skill: "content-draft", decisions: 2, answered: 2, agreed: 1, agreement: 0.5, avgScore: 7 },
      { skill: "positioning-memo", decisions: 1, answered: 1, agreed: 1, agreement: 1, avgScore: 4 },
    ]);
    const { client, fake } = await fakeQuiver();
    fake.decisions.push(...(rows as never[]));
    const report = await buildReport(client);
    expect(report.lowest[0]!.skill).toBe("positioning-memo");
    expect(formatReport(report)).toContain("content-draft");
  });
});

describe("logs and telemetry", () => {
  it("writes run logs to runs/<job>/<run_id>.jsonl on disk hosts and finds them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-runs-"));
    const config = makeConfig({ logs: { dir } });
    const tel = startTelemetry({ config, job: "weekly-report", runId: "local-1", redact: createRedactor([]), env: {} });
    tel.setRunId("run_42");
    tel.setRunId("run_42");
    tel.log.event("hello", { n: 1 });
    await tel.span("step x", {}, async () => "ok");
    await expect(tel.span("step y", {}, async () => Promise.reject(new Error("bad")))).rejects.toThrow("bad");
    await tel.end("done");
    const path = findRunLog(dir, "run_42");
    expect(path).toBe(runLogPath(config, "weekly-report", "run_42"));
    const lines: string[] = [];
    printLog(path!, (l) => lines.push(l));
    expect(lines.some((l) => l.includes("hello"))).toBe(true);
    expect(lines.some((l) => l.includes('"status":"error"'))).toBe(true);
    expect(findRunLog(dir, "../etc")).toBeNull();
    expect(findRunLog("/does/not/exist", "x")).toBeNull();
    expect(formatLine("not json")).toBe("not json");
  });

  it("follows a log and stops at the job span", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-follow-"));
    const path = join(dir, "r.jsonl");
    writeFileSync(path, JSON.stringify({ ts: "t", level: "info", event: "run.started" }) + "\n");
    const lines: string[] = [];
    const done = followLog(path, (l) => lines.push(l));
    setTimeout(() => appendFileSync(path, JSON.stringify({ ts: "t", level: "info", event: "span", name: "job demo" }) + "\n"), 50);
    await done;
    expect(lines).toHaveLength(2);
    const ac = new AbortController();
    const p = followLog(path, () => undefined, ac.signal);
    ac.abort();
    await p;
  });

  it("prunes logs older than the retention window", () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-prune-"));
    mkdirSync(join(dir, "job"));
    writeFileSync(join(dir, "stray.txt"), "");
    const old = join(dir, "job", "old.jsonl");
    const fresh = join(dir, "job", "new.jsonl");
    writeFileSync(old, "");
    writeFileSync(fresh, "");
    const now = new Date("2026-11-27T00:00:00Z");
    utimesSync(old, new Date("2026-10-01"), new Date("2026-10-01"));
    utimesSync(fresh, now, now);
    expect(pruneRuns(dir, 30, now)).toEqual([old]);
    expect(existsSync(fresh)).toBe(true);
    expect(pruneRuns("/does/not/exist", 30, now)).toEqual([]);
  });

  it("chooses the mode and sink by host and env", () => {
    expect(telemetryMode({})).toBe("local");
    expect(telemetryMode({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://x" })).toBe("otlp");
    expect(hasDisk("local")).toBe(true);
    expect(hasDisk("railway")).toBe(true);
    expect(hasDisk("vercel")).toBe(false);
    const sink = new MemorySink();
    const log = new RunLog({ job: "j", runId: "r", sink, redact: createRedactor(["topsecretvalue"]) });
    log.event("e", { key: "topsecretvalue" }, "warn");
    expect(sink.records()[0]).toMatchObject({ level: "warn", run_id: "r", key: "[redacted]" });
    const dir = mkdtempSync(join(tmpdir(), "artemis-sink-"));
    fileSink(join(dir, "a", "b.jsonl")).write("x");
    expect(existsSync(join(dir, "a", "b.jsonl"))).toBe(true);
  });

  it("redacts span attributes and status messages before any exporter sees them", async () => {
    const seen: { attributes: Record<string, unknown>; message: string | undefined }[] = [];
    const capture = {
      export: (spans: { attributes: Record<string, unknown>; status: { message?: string } }[], done: (r: { code: number }) => void) => {
        for (const sp of spans) seen.push({ attributes: sp.attributes, message: sp.status.message });
        done({ code: ExportResultCode.SUCCESS });
      },
      shutdown: async () => undefined,
    };
    const tel = startTelemetry({ config: makeConfig(), job: "j", runId: "r", redact: createRedactor(["qk_agent_secret_123"]), sink: new MemorySink(), env: {}, exporters: [capture as never] });
    await tel.span("step", { "artemis.note": "key qk_agent_secret_123" }, async () => undefined);
    await expect(tel.span("boom", {}, async () => Promise.reject(new Error("failed with ghp_abcdefghijklmnopqrstuvwxyz")))).rejects.toThrow();
    await tel.end("failed", { "artemis.error": "qk_agent_secret_123" });
    const text = JSON.stringify(seen);
    expect(text).not.toContain("qk_agent_secret_123");
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
    expect(seen.find((x) => x.message)!.message).toBe("failed with [redacted]");
  });

  it("starts OTLP exporters when configured and sends a doctor test span", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.url));
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = endpoint;
    try {
      const tel = startTelemetry({ config: makeConfig({ host: "vercel" }), job: "j", runId: "r", redact: createRedactor([]), sink: new MemorySink(), env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } });
      expect(tel.mode).toBe("otlp");
      tel.log.event("hello");
      await tel.end("failed");
      expect(received).toEqual(expect.arrayContaining(["/v1/traces", "/v1/logs"]));
      expect(await sendTestSpan()).toEqual({ ok: true });
    } finally {
      delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
      server.close();
    }
    const okExporter = new JsonLineSpanExporter(() => new RunLog({ job: "j", runId: "r", sink: new MemorySink(), redact: (v) => v }));
    expect(await sendTestSpan(okExporter)).toEqual({ ok: true });
    const failing = { export: (_s: unknown, done: (r: { code: number; error?: Error }) => void) => done({ code: ExportResultCode.FAILED, error: new Error("401") }), shutdown: async () => undefined };
    expect(await sendTestSpan(failing as never)).toEqual({ ok: false, error: "401" });
  });
});

describe("treg adapter", () => {
  it("calls https://treg.to/call/<provider>/<path> with the team headers", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const treg = new TregClient({
      token: "tt_123",
      org: "acme",
      fetch: async (url, init) => {
        calls.push({ url: String(url), ...(init ? { init } : {}) });
        return Response.json([{ tasks: [] }]);
      },
    });
    const res = await treg.call(TREG_PATHS.googleOrganic, { body: [{ keyword: "webhook retries", location_code: 2840, language_code: "en", load_async_ai_overview: true }] });
    expect(res.status).toBe(200);
    expect(calls[0]!.url).toBe("https://treg.to/call/dataforseo/serp/google/organic/live/advanced");
    expect(calls[0]!.init!.method).toBe("POST");
    expect(calls[0]!.init!.headers).toMatchObject({ "X-Treg-Token": "tt_123", "X-Treg-Org": "acme" });
    expect(treg.url("posthog/api/projects", { limit: "1" })).toBe("https://treg.to/call/posthog/api/projects?limit=1");
    expect(() => treg.url("../etc/passwd")).toThrow();
    expect(() => treg.url("noslash")).toThrow();
  });

  it("maps 401, 402, 429 and Treg's own 404", async () => {
    const mk = (status: number, headers: Record<string, string> = {}) => new TregClient({ token: "t", fetch: async () => new Response("x", { status, headers }) });
    await expect(mk(401).call("a/b")).rejects.toBeInstanceOf(AuthError);
    await expect(mk(402).call("a/b")).rejects.toBeInstanceOf(AuthError);
    await expect(mk(429).call("a/b")).rejects.toBeInstanceOf(RateLimitError);
    await expect(mk(404, { "x-treg-error": "1" }).call("a/b")).rejects.toThrow(/no catalog tool/);
    expect((await mk(404).call("a/b")).body).toBe("x");
    expect(await mk(403).checkPaths(["a/b"])).toEqual([{ path: "a/b", ok: false, detail: "auth 403" }]);
    const throwing = new TregClient({ token: "t", fetch: async () => Promise.reject(new Error("dns")) });
    expect((await throwing.checkPaths(["a/b"]))[0]!.detail).toBe("dns");
  });
});
