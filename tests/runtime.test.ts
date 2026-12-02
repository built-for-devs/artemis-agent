import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TimeoutError } from "../src/errors.ts";
import { Gateway } from "../src/gateway/index.ts";
import { defineJob } from "../src/job.ts";
import { agentLoop } from "../src/runner/loop.ts";
import { buildRegistry, fetchPage, idsIn, ToolRegistry } from "../src/runner/tools.ts";
import { buildPrompt } from "../src/runner/prompt.ts";
import { pickAudience } from "../src/runner/context.ts";
import { carryoutTimeoutSec, deployWebhook, runCarryoutCycle, runNamedJob } from "../src/runtime.ts";
import { loadSkill } from "../src/skills/loader.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { sign } from "../src/triggers/webhook.ts";
import { factoryFor, fakeQuiver, finish, fixedNow, judge, LOCAL, makeConfig, ROOT, ScriptedAdapter, text, toolCall } from "./helpers.ts";

afterAll(() => rmSync(join(ROOT, "runs-test"), { recursive: true, force: true }));

const postJob = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 60, hosted: true });
const hookJob = defineJob({ name: "change-pipeline", skill: "demo-post", webhook: "deploy", tools: ["quiver.read"], timeoutSec: 60, hosted: true, pre: async (ctx) => ({ changes: [ctx.inputs["event"]] }) });
const jobs = new Map([
  ["demo-post-job", postJob],
  ["change-pipeline", hookJob],
]);

describe("runtime wiring", () => {
  it("runNamedJob runs a job by name and rejects unknown names", async () => {
    const { client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([finish({ output: "P" }), judge([5, 5]), text("1. ok")]);
    const res = await runNamedJob(makeConfig(), "demo-post-job", { force: true, audience: "platform-engineers", inputs: { topic: "replay" } }, { quiver: client, jobs, adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {} });
    expect(res.status).toBe("done");
    await expect(runNamedJob(makeConfig(), "nope", {}, { quiver: client, jobs })).rejects.toThrow(/no job named nope/);
  });

  it("runCarryoutCycle runs under its own run and reruns skills for answers", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const id = await client.createDecision({ type: "answer", question: "Which week?", idempotency_key: "k", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
    fake.answer(id, { text: "last week" });
    const adapter = new ScriptedAdapter([finish({ output: "Post", artifact_url: "https://quiver.test/a/1" }), judge([5, 5]), text("1. ok")]);
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.status).toBe("done");
    expect(res.summary!.done).toEqual([id]);
    expect(fake.decisions.find((d) => d.id === id)!["result_url"]).toBe("https://quiver.test/a/1");
    const run = fake.runs.find((r) => r.job === "carryout")!;
    expect(run.status).toBe("done");
    expect((run.summary as { headline: string }).headline).toBe("1 of 1 carried out");
    const prompt = (adapter.requests[0]!.req.messages[0]!.content[0] as { text: string }).text;
    expect(prompt).toContain('"answer": "last week"');
    // The lock covers the host's own limit, and the cycle's deadline sits inside it.
    expect(Date.parse(run.lock_until) - Date.parse(run.started_at)).toBe((900 + 300) * 1000);
  });

  it("closes the run get_skill opened for a carry-out rerun, done or failed, with no cost of its own", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const ok = await client.createDecision({ type: "answer", question: "Which week?", idempotency_key: "k1", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
    fake.answer(ok, { text: "last week" });
    const adapter = new ScriptedAdapter([finish({ output: "Post", artifact_url: "https://quiver.test/a/1" }), judge([5, 5]), text("1. ok")]);
    await runCarryoutCycle(makeConfig(), { quiver: client, jobs, adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    const skillRun = fake.runs.find((r) => r.job === "demo-post-job")!;
    expect(skillRun).toMatchObject({ status: "done", cost: 0 });

    const bad = await fakeQuiver({ now: fixedNow() });
    const failing = await bad.client.createDecision({ type: "answer", question: "Which week?", idempotency_key: "k2", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
    bad.fake.answer(failing, { text: "last week" });
    const broken = new ScriptedAdapter([], () => {
      throw new Error("provider down");
    });
    await runCarryoutCycle(makeConfig(), { quiver: bad.client, jobs, adapterFactory: factoryFor(broken), sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(bad.fake.runs.find((r) => r.job === "demo-post-job")).toMatchObject({ status: "failed", failed_step: "carryout", error: "provider down" });

    // A rerun whose job holds its lock is refused by get_skill and fails that decision.
    const held = await fakeQuiver({ now: fixedNow() });
    held.fake.runStarted("demo-post-job", 600, false);
    const blocked = await held.client.createDecision({ type: "answer", question: "Which week?", idempotency_key: "k3", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
    held.fake.answer(blocked, { text: "last week" });
    const res = await runCarryoutCycle(makeConfig(), { quiver: held.client, jobs, adapterFactory: factoryFor(new ScriptedAdapter([])), sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.summary!.done).not.toContain(blocked);
    expect(held.fake.runs.filter((r) => r.job === "demo-post-job")).toHaveLength(1);
  });

  it("budgets a carry-out cycle to the host's function limit", () => {
    expect(carryoutTimeoutSec(makeConfig({ host: "vercel" }))).toBe(300);
    expect(carryoutTimeoutSec(makeConfig({ host: "vercel", vercel: { plan: "pro" } }))).toBe(800);
    expect(carryoutTimeoutSec(makeConfig({ host: "netlify" }))).toBe(900);
  });

  it("runCarryoutCycle refuses while another cycle holds the lock, and reports a Quiver outage", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    fake.runStarted("carryout", 900, false);
    expect((await runCarryoutCycle(makeConfig(), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow() })).status).toBe("refused");
    fake.failures.set("run_started", "down");
    expect((await runCarryoutCycle(makeConfig(), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow() })).status).toBe("failed");
    fake.failures.delete("run_started");
    fake.runs.splice(0);
    fake.failures.set("list_decisions", "boom");
    const failed = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow() });
    expect(failed).toMatchObject({ status: "failed" });
    expect(fake.runs[0]!.status).toBe("failed");
  });

  it("runCarryoutCycle fails closed with a decision when spend cannot be read", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const id = await client.createDecision({ type: "answer", question: "Q?", idempotency_key: "k", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
    fake.answer(id, { text: "go" });
    fake.failures.set("spend", "spend table unavailable");
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow() });
    expect(res).toMatchObject({ status: "failed", reason: expect.stringMatching(/spend unavailable/) });
    expect(fake.decisions.find((d) => d.id === id)!.status).toBe("answered");
    expect(fake.decisions.some((d) => /spend/.test(String(d["question"])))).toBe(true);
    expect(fake.runs[0]).toMatchObject({ status: "failed", failed_step: "start" });
  });

  it("deployWebhook runs the webhook job with the event and dedupes", async () => {
    const { fake, client } = await fakeQuiver();
    const secret = "a-very-long-deploy-secret";
    const config = makeConfig({ watch: { repos: ["acme/product"], deployHookSecret: secret } });
    const body = JSON.stringify({ ref: "refs/heads/main", after: "sha1", repository: { full_name: "acme/product" } });
    const adapter = new ScriptedAdapter([finish({ output: "Launch draft" }), judge([5, 5]), text("1. ok")]);
    const headers = { "x-hub-signature-256": sign(secret, body), "x-github-event": "push" };
    const deferred: (() => Promise<void>)[] = [];
    const deps = { quiver: client, jobs, adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {}, defer: ({ run }: { run: () => Promise<void> }) => void deferred.push(run) };
    // The response comes first; the pipeline runs after it.
    expect(await deployWebhook(config, { rawBody: body, headers }, deps)).toEqual({ status: 202, body: { accepted: true, sha: "sha1" } });
    expect(adapter.requests).toHaveLength(0);
    await deferred[0]!();
    const prompt = (adapter.requests[0]!.req.messages[0]!.content[0] as { text: string }).text;
    expect(prompt).toContain('"sha": "sha1"');
    expect((await deployWebhook(config, { rawBody: body, headers }, deps)).body).toMatchObject({ duplicate: true });
    expect(fake.seen.get("deploy:acme/product")).toEqual(["sha1"]);
  });
});

describe("agent loop and tools", () => {
  it("treats a plain answer as output and enforces deadlines and turn limits", async () => {
    const reg = new ToolRegistry();
    const gw = (script: ConstructorParameters<typeof ScriptedAdapter>[0], fallback?: ConstructorParameters<typeof ScriptedAdapter>[1]) =>
      new Gateway({ config: makeConfig(), adapterFactory: factoryFor(new ScriptedAdapter(script, fallback)) });
    const plain = await agentLoop({ gateway: gw([text("just text")]), registry: reg, system: "s", user: "u" });
    expect(plain.finish.output).toBe("just text");
    await expect(agentLoop({ gateway: gw([]), registry: reg, system: "s", user: "u", deadline: 1, now: () => 2 })).rejects.toBeInstanceOf(TimeoutError);
    await expect(agentLoop({ gateway: gw([], toolCall("nothing", {})), registry: reg, system: "s", user: "u", maxTurns: 2 })).rejects.toThrow(/2 turns/);
  });

  it("builds Treg, GitHub, page and skill-file tools from scopes", async () => {
    const { client } = await fakeQuiver();
    const skill = await loadSkill(LOCAL, "demo-report");
    const urls: string[] = [];
    const fetch = async (url: string) => {
      urls.push(url);
      if (url.includes("api.github.com")) return Response.json({ sha: "s", commit: { message: "m" }, files: [], total_commits: 1 });
      return new Response("<html>hi</html>", { headers: { "content-type": "text/html" } });
    };
    const config = makeConfig({ treg: { token: "tt_123" }, connectors: { github: "ghp_123456789012345678901234" }, watch: { repos: ["o/r"] } });
    const page = {
      resolve: async () => [{ address: "93.184.216.34", family: 4 as const }],
      transport: async () => ({ status: 200, headers: { "content-type": "text/html" }, body: (async function* () { yield new TextEncoder().encode("<html>hi</html>"); })() }),
    };
    const reg = await buildRegistry({ scopes: ["quiver.read", "treg.read", "repo.read", "browser.read"], quiver: client, skill, config, fetch, page, log: undefined, skills: LOCAL });
    expect(reg.names()).toEqual(expect.arrayContaining(["treg_call", "github_commit", "github_compare", "fetch_page", "read_skill_resource", "get_context", "get_metrics"]));
    // The skill's quiver_tools narrow the job's scopes: demo-report cites get_context and get_metrics only.
    expect(reg.names()).not.toContain("list_research_entries");
    expect((await reg.execute({ id: "1", name: "read_skill_resource", input: { uri: "references/method.md" } })).output).toContain("usual range");
    expect((await reg.execute({ id: "2", name: "read_skill_resource", input: { uri: "artemis://skills/demo-report/references/method.md" } })).output).toContain("usual range");
    expect((await reg.execute({ id: "3", name: "treg_call", input: { path: "dataforseo/serp/google/organic/live/advanced", method: "POST", body: [{ keyword: "k" }], query: { a: "1" } } })).isError).toBe(false);
    expect((await reg.execute({ id: "4", name: "github_commit", input: { repo: "o/r", sha: "s" } })).isError).toBe(false);
    expect((await reg.execute({ id: "5", name: "github_compare", input: { repo: "o/r", base: "a", head: "b" } })).isError).toBe(false);
    expect((await reg.execute({ id: "6", name: "fetch_page", input: { url: "https://relaywire.dev/llms.txt", user_agent: "GPTBot" } })).output).toContain("hi");
    expect((await reg.execute({ id: "7", name: "get_context", input: {} })).output).toContain("Relaywire");
    expect((await reg.execute({ id: "8", name: "missing", input: {} })).isError).toBe(true);
    expect((await reg.execute({ id: "9", name: "read_skill_resource", input: { uri: "../../x" } })).isError).toBe(true);
    expect(urls[0]).toBe("https://treg.to/call/dataforseo/serp/google/organic/live/advanced?a=1");
    await expect(fetchPage("http://localhost:3000/", undefined, { resolve: async () => [{ address: "127.0.0.1", family: 4 }] })).rejects.toThrow(/private/);
    await expect(fetchPage("file:///etc/passwd")).rejects.toThrow(/http/);
    expect(idsIn({ id: "a", nested: [{ artifact_id: "b" }], other: 1 })).toEqual(["a", "b"]);
  });

  it("builds the prompt from conventions, skill, rubric and run facts", async () => {
    const skill = await loadSkill(LOCAL, "demo-post");
    const p = buildPrompt({
      skill: { ...skill, conventions: "CONV" },
      rubric: null,
      context: { fields: { brandVoice: "plain" }, audience: { slug: "icp", entry: "devs", note: "no map" }, pulls: { research: [{ id: "r1" }] }, missing: ["proofPoints"], rubric: null },
      facts: { weekStart: "2026-11-16" },
      inputs: { topic: "replay" },
      existingArtifactId: "a1",
      feedback: "shorter",
    });
    expect(p.system).toContain("CONV");
    expect(p.system).toContain("This skill does not score.");
    for (const part of ["Audience: icp (no map)", "proofPoints", "## research", "weekStart", "topic", "Replace artifact a1", "shorter"]) expect(p.user).toContain(part);
  });

  it("picks the audience from the map, the only entry, or icpDefinition", () => {
    const map = { audiences: { a: { name: "A" }, b: { name: "B" } } };
    expect(pickAudience(map, "b")).toEqual({ slug: "b", entry: { name: "B" } });
    expect(pickAudience(map, "c")).toBeNull();
    expect(pickAudience(map, undefined)).toBeNull();
    expect(pickAudience({ audiences: { only: 1 } }, undefined)).toEqual({ slug: "only", entry: 1 });
    const list = { audiences: [{ slug: "a", name: "A" }, { slug: "b", name: "B" }] };
    expect(pickAudience(list, "b")).toEqual({ slug: "b", entry: { slug: "b", name: "B" } });
    expect(pickAudience(list, "c")).toBeNull();
    expect(pickAudience({ icpDefinition: "devs" }, undefined)).toMatchObject({ slug: "icp", entry: "devs" });
    expect(pickAudience({}, undefined)).toBeNull();
  });
});
