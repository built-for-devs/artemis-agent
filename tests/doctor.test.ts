import { describe, expect, it } from "vitest";
import { checkProductRepos, doctor, doctorExitCode, formatChecks, type Check } from "../src/commands/doctor.ts";
import { PERSONAL_KEY_MESSAGE } from "../src/commands/doctor-quiver.ts";
import type { CheckLevel } from "../src/commands/doctor-checks.ts";
import { defineJob, type JobDefinition } from "../src/job.ts";
import { QuiverToolError } from "../src/errors.ts";
import { agentQuiver, doctorFetch, fakeQuiver, makeConfig, workspace } from "./helpers.ts";

const ANTHROPIC_KEY = "sk-ant-test-key-0000000000";
const SECRET = "c".repeat(64);

/** The stock gtm-stack jobs' shape: hosted, 600 s, quiver scopes only, weekly-report for "buyers". */
const stock = (name: string, extra: Partial<JobDefinition> = {}): JobDefinition =>
  defineJob({ name, skill: "demo-report", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact", "quiver.metrics", "quiver.tasks"], timeoutSec: 600, hosted: true, ...extra });
const STOCK = [stock("daily-review"), stock("context-health"), stock("social-pipeline", { skill: "demo-post", tools: ["quiver.read", "quiver.saveArtifact", "quiver.saveContent"] }), stock("os-health", { timeoutSec: 300 }), stock("weekly-report", { audience: "buyers" })];

const by = (checks: Check[], name: string) => checks.filter((c) => c.name === name);
const run = (config = makeConfig(), jobs: JobDefinition[] = STOCK, deps: Partial<Parameters<typeof doctor>[2]> & { client?: Awaited<ReturnType<typeof agentQuiver>>["client"] } = {}) =>
  (async () => {
    const client = deps.client ?? (await agentQuiver()).client;
    return doctor(config, jobs, { connectQuiver: async () => client, fetch: doctorFetch(), env: {}, which: () => true, ...deps });
  })();

describe("doctor on a correct Vercel-only stack with an Agent MCP key", () => {
  it("exits 0, never mentions remember or internal names, and skips the local scheduler check", async () => {
    const config = makeConfig({ host: "vercel", vercel: { plan: "pro" }, models: { keys: { anthropic: ANTHROPIC_KEY } } });
    const checks = await run(config, STOCK, { env: { CRON_SECRET: SECRET }, which: () => false });
    const text = formatChecks(checks);
    expect(checks.filter((c) => c.level === "fail")).toEqual([]);
    expect(doctorExitCode(checks)).toBe(0);
    expect(checks.find((c) => c.service === "quiver")).toMatchObject({ name: "key", level: "ok" });
    expect(text).not.toMatch(/remember|Part 1|launchctl|crontab/);
    expect(by(checks, "scheduler")[0]).toMatchObject({ level: "ok", detail: expect.stringContaining("no local scheduler is needed") });
    // The audience the stock weekly-report names is missing from this workspace: a warning, not a failure.
    expect(by(checks, "job audiences")).toHaveLength(1);
  });
});

describe("doctor: the key kind", () => {
  it("fails a personal key as the first Quiver line, with the one thing to do", async () => {
    const { client } = await fakeQuiver();
    const checks = await run(makeConfig(), STOCK, { client });
    const first = checks.find((c) => c.service === "quiver")!;
    expect(first).toMatchObject({ name: "key", level: "fail" });
    expect(first.detail.startsWith(PERSONAL_KEY_MESSAGE)).toBe(true);
    expect(PERSONAL_KEY_MESSAGE).toBe("This is a personal key. Create an Agent MCP key in Settings → API tokens (admins only).");
    expect(doctorExitCode(checks)).toBe(1);
  });

  it("does not take propose_context_update as a sign of a personal key", async () => {
    const { client } = await agentQuiver();
    const checks = await run(makeConfig(), [], { client });
    expect(checks.find((c) => c.name === "key")!.level).toBe("ok");
  });
});

describe("doctor: Quiver tools the jobs need", () => {
  it("requires remember only for a job that saves memories, and says agent keys can't", async () => {
    const memoryJob = stock("memory-job", { tools: ["quiver.read", "quiver.memory"] });
    const agent = await run(makeConfig(), [...STOCK, memoryJob]);
    expect(by(agent, "tools the jobs need")).toEqual([
      expect.objectContaining({ level: "fail", detail: "memory-job saves memories (quiver.memory), but Agent MCP keys can't. Remove quiver.memory from the job's tools." }),
    ]);
    const without = await run(makeConfig(), STOCK);
    expect(by(without, "tools the jobs need")).toEqual([expect.objectContaining({ level: "ok", detail: "all there for 5 jobs" })]);
  });

  it("fails a missing write tool a job's scope needs and a missing runner tool", async () => {
    const { client, fake } = await agentQuiver();
    delete fake.tools["save_content"];
    delete fake.tools["spend"];
    const checks = await run(makeConfig(), STOCK, { client });
    const details = by(checks, "tools the jobs need").map((c) => `${c.level} ${c.detail}`);
    expect(details).toEqual([
      expect.stringMatching(/^fail Quiver doesn't offer spend, which the runner needs for every job and for carry-out/),
      expect.stringMatching(/^fail social-pipeline needs save_content \(quiver.saveContent\)/),
    ]);
  });
});

describe("doctor: model keys", () => {
  it("tests each key with a models-list call and never prints any part of it", async () => {
    const fetch = doctorFetch();
    const checks = await run(makeConfig({ models: { keys: { anthropic: ANTHROPIC_KEY } } }), [], { fetch });
    expect(fetch.calls).toContain("https://api.anthropic.com/v1/models?limit=1");
    expect(by(checks, "model key")).toEqual([expect.objectContaining({ service: "anthropic", level: "ok", detail: `set (${ANTHROPIC_KEY.length} chars), Anthropic accepted it` })]);
    expect(formatChecks(checks)).not.toContain(ANTHROPIC_KEY.slice(0, 4));
  });

  it("fails a key the provider rejects", async () => {
    const checks = await run(makeConfig(), [], { fetch: doctorFetch(undefined, 401) });
    const line = by(checks, "model key")[0]!;
    expect(line).toMatchObject({ level: "fail" });
    expect(line.detail).toMatch(/^Anthropic rejected the key \(401\)\. .*ANTHROPIC_API_KEY\.$/);
    expect(formatChecks(checks)).not.toContain("sk-a");
    expect(doctorExitCode(checks)).toBe(1);
  });

  it("warns when the provider can't be reached, and says a second key moves reviews", async () => {
    const offline = Object.assign(async () => Promise.reject(new Error("fetch failed: ENOTFOUND")), { calls: [] as string[] });
    const config = makeConfig({ models: { keys: { anthropic: ANTHROPIC_KEY, openai: "sk-openai-test-000000" } } });
    const down = await run(config, [], { fetch: offline });
    expect(by(down, "model key").map((c) => c.level)).toEqual(["warn", "warn"]);
    expect(doctorExitCode(down)).toBe(0);
    const fetch = doctorFetch();
    const up = await run(config, [], { fetch });
    expect(fetch.calls).toEqual(expect.arrayContaining(["https://api.openai.com/v1/models"]));
    expect(by(up, "reviews")[0]!.detail).toMatch(/^Drafts are reviewed by OpenAI .*not Anthropic/);
  });

  it("knows each provider's models request", async () => {
    const { modelsRequest, testModelKey } = await import("../src/commands/doctor-models.ts");
    expect(modelsRequest("google", "g").url).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models/);
    expect(modelsRequest("openrouter", "o").url).toBe("https://openrouter.ai/api/v1/key");
    const badGoogle = async () => new Response('{"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}', { status: 400 });
    expect(await testModelKey("google", "g", { fetch: badGoogle, timeoutMs: 1000 })).toEqual({ kind: "rejected", status: 400 });
    expect(await testModelKey("openai", "o", { fetch: async () => new Response("", { status: 500 }), timeoutMs: 1000 })).toEqual({ kind: "unchecked", reason: "OpenAI answered 500" });
  });
});

describe("doctor: jobs against the workspace", () => {
  it("warns when a job's audience doesn't exist, in plain words", async () => {
    const checks = await run(makeConfig(), [stock("weekly-report", { audience: "buyers" }), stock("ok-job", { audience: "backend-leads" })]);
    expect(by(checks, "job audiences")).toEqual([
      expect.objectContaining({
        level: "warn",
        detail: "weekly-report writes for audience 'buyers', which this workspace doesn't have. The job will run without an audience. Add it in Quiver → Context, or change the job's audience.",
      }),
    ]);
  });

  it("says the ICP is used when the workspace has no audiences at all", async () => {
    const ws = workspace();
    ws.context = { ...ws.context, audiences: [] };
    const { client } = await agentQuiver({}, ws);
    const checks = await run(makeConfig(), [stock("weekly-report", { audience: "buyers" })], { client });
    expect(by(checks, "job audiences")[0]!.detail).toContain("The job will use your ICP definition instead.");
  });

  it("warns on empty sections a job's skill reads, and passes when they're filled in", async () => {
    const ws = workspace();
    ws.context = { ...ws.context, aiVisibility: [], brandVoice: "" };
    const { client } = await agentQuiver({}, ws);
    const checks = await run(makeConfig(), [stock("weekly-report")], { client });
    expect(by(checks, "sections the jobs read")).toEqual([
      expect.objectContaining({ level: "warn", detail: expect.stringMatching(/^weekly-report reads brand voice and ai visibility, which are empty in Quiver\. The job runs/) }),
    ]);
    const full = await run(makeConfig(), [stock("weekly-report")]);
    expect(by(full, "marketing context")).toEqual([expect.objectContaining({ level: "ok", detail: "every audience and section the jobs read is filled in" })]);
  });

  it("fails when the workspace has no marketing context", async () => {
    const ws = workspace();
    ws.context = {};
    const { client } = await agentQuiver({}, ws);
    const checks = await run(makeConfig(), STOCK, { client });
    expect(by(checks, "marketing context")[0]).toMatchObject({ level: "fail", detail: expect.stringContaining("Quiver has no marketing context yet") });
  });
});

describe("doctor: host, CRON_SECRET and timeouts", () => {
  it("warns, not fails, when the local scheduler is missing", async () => {
    const checks = await run(makeConfig(), [], { which: () => false, platform: "linux" });
    expect(by(checks, "crontab found")[0]).toMatchObject({ level: "warn", detail: expect.stringContaining("only needed for local schedules") });
    const mac = await run(makeConfig(), [], { which: () => true, platform: "darwin" });
    expect(by(mac, "launchctl found")[0]).toMatchObject({ level: "ok" });
  });

  it("checks CRON_SECRET on Vercel without printing it", async () => {
    const vercel = makeConfig({ host: "vercel", vercel: { plan: "pro" } });
    const level = async (config: ReturnType<typeof makeConfig>, env: NodeJS.ProcessEnv) => by(await run(config, [], { env }), "CRON_SECRET").map((c) => c.level);
    expect(await level(vercel, { CRON_SECRET: "undefined" })).toEqual(["fail"]);
    expect(await level(vercel, { CRON_SECRET: " " })).toEqual(["fail"]);
    expect(await level(vercel, {})).toEqual(["warn"]);
    expect(await level(vercel, { CRON_SECRET: "short-secret" })).toEqual(["warn"]);
    expect(await level(vercel, { CRON_SECRET: SECRET })).toEqual(["ok"]);
    // Local host: checked only when it's set, and never fatal.
    expect(await level(makeConfig(), {})).toEqual([]);
    expect(await level(makeConfig(), { CRON_SECRET: "undefined" })).toEqual(["warn"]);
    const text = formatChecks(await run(vercel, [], { env: { CRON_SECRET: "short-secret" } }));
    expect(text).not.toContain("short-secret");
    expect(text).toContain("Only 12 characters");
  });

  it("fails a hosted job whose timeout is over the plan's function limit, naming job and plan", async () => {
    const hobby = await run(makeConfig({ host: "vercel" }), STOCK, { env: { CRON_SECRET: SECRET } });
    const over = by(hobby, "job timeouts");
    expect(over.filter((c) => c.level === "fail").map((c) => c.detail.split(" ")[0])).toEqual(["daily-review", "context-health", "social-pipeline", "weekly-report"]);
    expect(over[0]).toMatchObject({ level: "fail", detail: expect.stringContaining("Vercel Hobby stops functions at 300 s") });
    // os-health's 300 s is the plan's limit exactly: it fits, but with no room for the agent to finish cleanly.
    expect(over.filter((c) => c.level === "warn").map((c) => c.detail.split(" ")[0])).toEqual(["os-health"]);
    const pro = await run(makeConfig({ host: "vercel", vercel: { plan: "enterprise" } }), [...STOCK, stock("long", { timeoutSec: 900 }), stock("local-only", { timeoutSec: 1800, hosted: false })], { env: { CRON_SECRET: SECRET } });
    expect(by(pro, "job timeouts")).toEqual([expect.objectContaining({ level: "fail", detail: expect.stringMatching(/^long may run 900 s, but Vercel Enterprise stops functions at 800 s/) })]);
    const local = await run(makeConfig(), STOCK);
    expect(by(local, "job timeouts")).toEqual([]);
  });
});

describe("doctor: product repos", () => {
  it("warns when product repos are set without a GitHub token, and says nothing when none are set", () => {
    const lines: [string, CheckLevel, string][] = [];
    const add = (_s: string, name: string, level: CheckLevel, detail: string) => lines.push([name, level, detail]);
    checkProductRepos(add, makeConfig());
    expect(lines).toEqual([]);
    checkProductRepos(add, makeConfig({ product: { repos: ["acme/app"] } }));
    expect(lines[0]).toEqual(["product repos", "warn", "Product repos are set (acme/app) but GITHUB_TOKEN is not, so they can't be read. Add a read-only GitHub token. Other jobs are not affected."]);
    checkProductRepos(add, makeConfig({ product: { repos: ["acme/app"] }, connectors: { github: "ghp_123456789012345678901234" } }));
    expect(lines[1]).toEqual(["product repos", "ok", "Product repos can be read: acme/app."]);
  });

  it("does not take restore_context_version alone as a personal key", async () => {
    const ws = workspace();
    const { client } = await fakeQuiver({}, { ...ws, settings: { ...ws.settings, removeTools: ["apply_context_update", "answer_decision", "action_proposal"] } });
    const checks = await run(makeConfig(), [], { client });
    expect(checks.find((c) => c.name === "key")!.level).toBe("ok");
  });
});

describe("doctor review fixes", () => {
  it("never prints any part of a model key, even one with a line break that makes fetch throw", async () => {
    const key = "sk-ant-api03-SECRETPARTONE\nSECRETPARTTWO-0000";
    const throwing = Object.assign(async (_u: string, init?: RequestInit) => {
      throw new TypeError(`Headers.append: "${(init?.headers as Record<string, string>)["x-api-key"]}" is an invalid header value.`);
    }, { calls: [] as string[] });
    const checks = await run(makeConfig({ models: { keys: { anthropic: key } } }), [], { fetch: throwing });
    const text = formatChecks(checks);
    expect(text).not.toContain("SECRETPARTONE");
    expect(text).not.toContain("SECRETPARTTWO");
    expect(by(checks, "model key")[0]).toMatchObject({ level: "fail", detail: expect.stringContaining("line break") });
  });

  it("scrubs config secrets from any error doctor prints", async () => {
    const token = "ghp_SECRETTOKENVALUE123456789";
    const leaky = doctorFetch(async () => {
      throw new TypeError(`Headers.append: "Bearer ${token}" is an invalid header value.`);
    });
    const checks = await run(makeConfig({ connectors: { github: token } }), [], { fetch: leaky });
    expect(formatChecks(checks)).not.toContain("SECRETTOKENVALUE");
  });

  it("never prints a placeholder CRON_SECRET", async () => {
    const checks = await run(makeConfig({ host: "vercel", vercel: { plan: "pro" } }), [], { env: { CRON_SECRET: "changeme-placeholder" } });
    expect(formatChecks(checks)).not.toContain("changeme");
    const undef = await run(makeConfig({ host: "vercel", vercel: { plan: "pro" } }), [], { env: { CRON_SECRET: "undefined" } });
    expect(formatChecks(undef)).not.toMatch(/"undefined"|word "/);
    expect(by(undef, "CRON_SECRET")[0]!.level).toBe("fail");
  });

  it("requires list_jobs for carry-out and the dedupe tools", async () => {
    for (const tool of ["list_jobs", "last_seen", "mark_seen"]) {
      const { client, fake } = await agentQuiver();
      delete fake.tools[tool];
      const checks = await run(makeConfig(), [], { client });
      expect(by(checks, "tools the jobs need")[0]).toMatchObject({ level: "fail", detail: expect.stringContaining(tool) });
    }
  });

  it("fails a rejected Treg token when a loaded job reads paid data, warns otherwise", async () => {
    const treg = doctorFetch(async (url) => (url.startsWith("https://treg.to/") ? new Response("no", { status: 401 }) : new Response("nf", { status: 404 })));
    const config = makeConfig({ treg: { token: "treg_token_123456" } });
    const paid = await run(config, [stock("weekly-report", { tools: ["quiver.read", "analytics.read"] })], { fetch: treg });
    expect(paid.filter((c) => c.service === "treg").every((c) => c.level === "fail")).toBe(true);
    expect(paid.find((c) => c.service === "treg")!.detail).toMatch(/Treg rejected the token/);
    const none = await run(config, [stock("weekly-report")], { fetch: treg });
    expect(none.filter((c) => c.service === "treg").every((c) => c.level === "warn")).toBe(true);
  });

  it("only fails a rejected key for the providers the jobs use (main and reviewer)", async () => {
    const fetch = doctorFetch(async () => new Response("nf", { status: 404 }));
    const gemini = Object.assign(async (url: string, init?: RequestInit) => (url.includes("generativelanguage") ? new Response("bad", { status: 403 }) : fetch(url, init)), { calls: [] as string[] });
    const config = makeConfig({ models: { keys: { anthropic: ANTHROPIC_KEY, openai: "sk-openai-test-000000", google: "AIza-test-0000000000" }, review: { provider: "openai", model: "gpt-5.5-mini" } } });
    const checks = await run(config, [], { fetch: gemini });
    expect(by(checks, "model key").find((c) => c.service === "google")).toMatchObject({ level: "warn", detail: expect.stringContaining("No job uses Google") });
    const main = await run(makeConfig({ models: { keys: { anthropic: ANTHROPIC_KEY } } }), [], { fetch: doctorFetch(undefined, 401) });
    expect(by(main, "model key")[0]!.level).toBe("fail");
  });
});

describe("doctor internal review fixes", () => {
  const failingContext = (client: Awaited<ReturnType<typeof agentQuiver>>["client"], message: string) =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "getContext") return async () => { throw new QuiverToolError("get_context", message); };
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });

  it("fails on missing context only when the error says so, and warns with the reason otherwise", async () => {
    const { client } = await agentQuiver();
    const none = await run(makeConfig(), STOCK, { client: failingContext(client, "No active context version found. Complete onboarding at /setup first.") });
    expect(by(none, "marketing context")[0]).toMatchObject({ level: "fail", detail: expect.stringContaining("Quiver has no marketing context yet") });
    const other = await agentQuiver();
    const busy = await run(makeConfig(), STOCK, { client: failingContext(other.client, "rate limited, try again in 30 s") });
    expect(by(busy, "marketing context")[0]).toMatchObject({ level: "warn", detail: expect.stringMatching(/^couldn't read the marketing context: .*rate limited/) });
  });

  it("prints only the OTLP endpoint's origin and scrubs the OTLP header values", async () => {
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: "https://user:pw@otel.example.com:4318/v1/traces?token=abc", OTEL_EXPORTER_OTLP_HEADERS: "x-honeycomb-team=HCSECRETVALUE123,other=two%20words" };
    const ok = await run(makeConfig(), [], { env, testSpan: async () => ({ ok: true }) });
    const line = by(ok, "OTLP endpoint")[0]!;
    expect(line.detail).toBe("accepted a test span: https://otel.example.com:4318");
    const bad = await run(makeConfig(), [], { env, testSpan: async () => ({ ok: false, error: "401 from x-honeycomb-team=HCSECRETVALUE123" }) });
    expect(formatChecks(bad)).not.toContain("HCSECRETVALUE123");
  });

  it("reports every missing write tool for a job, not only quiver.memory", async () => {
    const { client, fake } = await agentQuiver();
    delete fake.tools["save_artifact"];
    const job = stock("both", { tools: ["quiver.read", "quiver.memory", "quiver.saveArtifact"] });
    const checks = await run(makeConfig(), [job], { client });
    const lines = by(checks, "tools the jobs need").map((c) => c.detail);
    expect(lines).toEqual([expect.stringContaining("quiver.memory"), expect.stringMatching(/both needs save_artifact \(quiver\.saveArtifact\)/)]);
  });

  it("tells you to update CRON_SECRET in the Vercel project, then redeploy", async () => {
    const vercel = makeConfig({ host: "vercel", vercel: { plan: "pro" } });
    for (const value of ["short-secret", "undefined"]) {
      const checks = await run(vercel, [], { env: { CRON_SECRET: value } });
      expect(by(checks, "CRON_SECRET")[0]!.detail).toContain("update it in the Vercel project, then redeploy");
    }
  });
});
