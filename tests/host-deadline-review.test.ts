// Review follow-ups for the host deadline: the end of a run fits before the kill (Quiver 429
// waits, optional steps, each call's own timeout), setup counts toward the invocation, a dropped
// redraft keeps the first draft and its artifact, aborted calls are counted, and the failure
// decision doesn't offer a retry that would hit the same limit.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { SpendCapError } from "../src/errors.ts";
import { Gateway } from "../src/gateway/index.ts";
import { AnthropicAdapter } from "../src/gateway/providers/anthropic.ts";
import { GoogleAdapter } from "../src/gateway/providers/google.ts";
import { OpenAIAdapter } from "../src/gateway/providers/openai.ts";
import type { CompletionRequest, ProviderResult } from "../src/gateway/types.ts";
import { defineJob } from "../src/job.ts";
import { HostDeadlineError } from "../src/errors.ts";
import { QuiverClient } from "../src/quiver/client.ts";
import { runJob } from "../src/runner/index.ts";
import { ToolRegistry } from "../src/runner/tools.ts";
import { runNamedJob } from "../src/runtime.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { factoryFor, fakeQuiver, finish, judge, makeConfig, ROOT, ScriptedAdapter, text, toolCall, type Script } from "./helpers.ts";

afterAll(() => rmSync(join(ROOT, "runs-test"), { recursive: true, force: true }));

const START = Date.parse("2026-11-27T10:00:00.000Z");
function clock() {
  let t = START;
  return { now: () => new Date(t), advance: (sec: number) => void (t += sec * 1000), at: () => t };
}
type Clock = ReturnType<typeof clock>;
const after = (c: Clock, sec: number, result: ProviderResult): Script => () => (c.advance(sec), result);
const job = (timeoutSec: number) => defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec, hosted: true });
const save = () => toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" });
const hobby = () => makeConfig({ host: "vercel" });
const finishedAt = (run: { finished_at?: string }) => Date.parse(run.finished_at ?? "") - START;

describe("the end of a hosted run fits before the host's kill", () => {
  it("a Quiver 429 that asks for a 60 s wait at 261 s can't push run_finished past 300 s", async () => {
    const c = clock();
    const { fake, client } = await fakeQuiver({ now: c.now, sleep: async (ms) => c.advance(ms / 1000) });
    fake.transient.set("create_decision", { message: "429 Too Many Requests", times: 1 });
    const adapter = new ScriptedAdapter([after(c, 130, save()), after(c, 131, save())]);
    const out = await runJob({ job: job(300) }, { config: hobby(), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: c.now, env: {} });
    expect(out.status).toBe("failed");
    const run = fake.runs[0]!;
    expect(run.status).toBe("failed");
    expect(finishedAt(run)).toBeLessThan(300_000);
  });

  it("skips the failure decision when too little time is left for it, and still calls run_finished", async () => {
    const c = clock();
    const { fake, client } = await fakeQuiver({ now: c.now });
    // The loop only stops at 295 s: 5 s before the kill, with no room for optional work.
    const adapter = new ScriptedAdapter([after(c, 295, save())]);
    const out = await runJob({ job: job(300) }, { config: hobby(), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: c.now, env: {} });
    expect(out.status).toBe("failed");
    expect(fake.decisions).toHaveLength(0);
    expect(fake.runs[0]!.status).toBe("failed");
    expect(finishedAt(fake.runs[0]!)).toBeLessThan(300_000);
  });

  it("holds the notify webhook to the time left, so a hung webhook can't eat the last write", async () => {
    const c = clock();
    const { fake, client } = await fakeQuiver({ now: c.now });
    // The invocation started 289.95 s ago: 50 ms remain once 10 s are kept for run_finished.
    const hung = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const started = Date.now();
    const out = await runJob(
      { job: job(300) },
      { config: makeConfig({ host: "vercel", notify: { webhook: "https://hooks.test/x" } }), quiver: client, adapterFactory: factoryFor(new ScriptedAdapter([])), sink: new MemorySink(), now: c.now, env: {}, fetch: hung, invocationStartedAt: START - 289_950 },
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(out.status).toBe("failed");
    expect(fake.runs[0]!.status).toBe("failed");
  });

  it("a failed run for time doesn't offer Retry now, which would hit the same limit", async () => {
    const c = clock();
    const { fake, client } = await fakeQuiver({ now: c.now });
    const adapter = new ScriptedAdapter([], () => (c.advance(90), save()));
    const out = await runJob({ job: job(300) }, { config: hobby(), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: c.now, env: {} });
    expect(out.status).toBe("failed");
    const decision = fake.decisions.find((d) => d["type"] === "pick_one")!;
    const labels = (decision["options"] as { label: string }[]).map((o) => o.label);
    expect(labels).toEqual(["Pause this job", "Dismiss"]);
    expect(String(decision["summary"])).toMatch(/same limit/);
  });
});

describe("setup before the run counts toward the invocation", () => {
  it("runNamedJob counts the host's limit from the invocation's start, not from runJob", async () => {
    const c = clock();
    const { client } = await fakeQuiver({ now: c.now });
    const adapter = new ScriptedAdapter([], () => (c.advance(40), save()));
    // The invocation started 200 s ago: 60 s of the 260 remain, so two 40 s calls are the most.
    await runNamedJob(hobby(), "demo-post-job", {}, { quiver: client, jobs: new Map([["demo-post-job", job(300)]]), adapterFactory: factoryFor(adapter), now: c.now, sink: new MemorySink(), env: {}, invocationStartedAt: START - 200_000 });
    expect(adapter.requests).toHaveLength(2);
  });
});

describe("a redraft that runs out of time falls back to the first draft", () => {
  /** A first draft that scores low, then a redraft whose second score has no time left. */
  async function slowRedraft(opts: { sameDayArtifact?: boolean } = {}) {
    const c = clock();
    const { fake, client } = await fakeQuiver({ now: c.now });
    let artifactId = "";
    if (opts.sameDayArtifact) {
      const saved = (await client.call("save_artifact", { title: "Today's post", type: "social_content", content: "FIRST original", tags: ["platform-engineers"], skill_used: "artemis:demo-post" })) as { id: string };
      artifactId = saved.id;
    }
    const edit = (content: string) => toolCall("update_artifact", { artifact_id: artifactId, content });
    const script: Script[] = opts.sameDayArtifact
      ? [after(c, 20, edit("FIRST draft")), finish({ output: "FIRST draft", artifact_id: artifactId }), judge([1, 1], true), edit("SECOND draft"), after(c, 245, finish({ output: "SECOND draft", artifact_id: artifactId }))]
      : [after(c, 20, finish({ output: "A seamless post." })), after(c, 10, judge([1, 1], true)), after(c, 235, finish({ output: "Relaywire replays any event." }))];
    const adapter = new ScriptedAdapter(script, text("1. Still thin."));
    const out = await runJob({ job: job(300) }, { config: hobby(), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: c.now, env: {} });
    return { fake, client, adapter, out, artifactId };
  }

  it("keeps the first draft and its score, routes as normal, and says so", async () => {
    const { fake, out, adapter } = await slowRedraft();
    expect(out.status).toBe("done");
    expect(adapter.requests.filter((r) => r.req.purpose === "score")).toHaveLength(1);
    expect(fake.decisions).toHaveLength(1);
    expect(fake.decisions[0]!["recommend"]).toBe("no");
    expect((out.finding?.noted ?? []).map((n) => n.metric)).toContain("The redraft ran out of time before Vercel Hobby's 300 s limit and was dropped. The first draft is what the decision shows; check the saved draft in Quiver.");
  });

  it("puts the first draft back in a same-day artifact the redraft had edited, so it matches its score", async () => {
    const { fake, artifactId, out } = await slowRedraft({ sameDayArtifact: true });
    expect(out.status).toBe("done");
    const artifact = fake.ws.artifacts.find((a) => a["id"] === artifactId)!;
    expect(artifact["content"]).toBe("FIRST draft");
    expect(fake.decisions[0]!["artifact_id"]).toBe(artifactId);
  });
});

describe("calls the host's time cuts short", () => {
  const config = makeConfig();
  const limit = (ms: number) => ({ remainingMs: () => ms, stopError: (p: string) => new HostDeadlineError(`stopped at ${p}`) });

  it("records an aborted model call as an estimated usage entry that counts toward the caps", async () => {
    const hanging = { complete: () => new Promise<never>(() => undefined) };
    const capped = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, spend: { perJobUsd: 0.0001, perDayUsd: 10 } } });
    const gw = new Gateway({ config: capped, adapterFactory: () => hanging as never, callLimit: limit(30) });
    const big = "x".repeat(40_000);
    await expect(gw.complete({ tier: "draft", system: big, messages: [], purpose: "agent-loop" })).rejects.toBeInstanceOf(HostDeadlineError);
    const [trace] = gw.traces;
    expect(trace).toMatchObject({ aborted: true, outputTokens: 0, purpose: "agent-loop" });
    expect(trace!.inputTokens).toBeGreaterThanOrEqual(10_000);
    expect(trace!.costUsd).toBeGreaterThan(0);
    expect(gw.usage[0]).toMatchObject({ calls: 1, output_tokens: 0, aborted_calls: 1 });
    // It counts: the next call is refused at the job cap.
    await expect(gw.complete({ tier: "draft", system: "s", messages: [] })).rejects.toBeInstanceOf(SpendCapError);
  });

  it("refuses a 429 wait that would cross the deadline, without sleeping", async () => {
    const { RateLimitError } = await import("../src/errors.ts");
    const { RateLimitStop } = await import("../src/util/backoff.ts");
    const sleeps: number[] = [];
    const adapter = { complete: async () => Promise.reject(new RateLimitError("anthropic")) };
    const gw = new Gateway({ config, adapterFactory: () => adapter as never, callLimit: limit(30_000), sleep: async (ms) => void sleeps.push(ms) });
    await expect(gw.complete({ tier: "draft", system: "s", messages: [] })).rejects.toBeInstanceOf(RateLimitStop);
    expect(sleeps).toEqual([]);
  });

  it("holds a Quiver call to the time left, and skips it when none is", async () => {
    const hung = { callTool: () => new Promise<never>(() => undefined), listTools: async () => [], readResource: async () => "", close: async () => undefined };
    const client = new QuiverClient(hung as never);
    client.setCallLimit(() => 30);
    const started = Date.now();
    await expect(client.call("get_context")).rejects.toBeInstanceOf(HostDeadlineError);
    expect(Date.now() - started).toBeLessThan(2000);
    client.setCallLimit(() => 0);
    await expect(client.call("get_context")).rejects.toBeInstanceOf(HostDeadlineError);
    client.setCallLimit(undefined);
    expect(typeof client.call).toBe("function");
  });

  it("holds a tool call to the time left, but never the finish tool", async () => {
    const reg = new ToolRegistry();
    reg.add({ name: "slow_io", description: "d", inputSchema: {} }, () => new Promise(() => undefined));
    reg.callLimit = () => 30;
    const started = Date.now();
    const r = await reg.execute({ id: "1", name: "slow_io", input: {} });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/ran out of time/);
    expect(Date.now() - started).toBeLessThan(2000);
    reg.callLimit = () => 0;
    const done = await reg.execute({ id: "2", name: "finish", input: { output: "x", headline: "h", line: "l" } });
    expect(done.isError).toBe(false);
  });
});

describe("each provider's SDK call gets the abort signal", () => {
  const req: CompletionRequest = { tier: "draft", system: "sys", messages: [{ role: "user", content: [{ type: "text", text: "go" }] }] };

  /** A fetch that never answers until its signal aborts; resolves with whether it got one. */
  function hangingFetch() {
    const state = { sawSignal: false };
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      state.sawSignal = Boolean(init?.signal);
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    });
    return state;
  }
  const settles = (p: Promise<unknown>) => Promise.race([p.then(() => "resolved", () => "rejected"), new Promise<string>((r) => setTimeout(() => r("hung"), 1500))]);

  it.each([
    ["anthropic", () => new AnthropicAdapter("sk-ant-x123456")],
    ["openai", () => new OpenAIAdapter("sk-x123456")],
    ["google", () => new GoogleAdapter("g-x123456")],
  ] as const)("%s stops its request when the signal aborts", async (_name, make) => {
    const state = hangingFetch();
    const controller = new AbortController();
    const pending = make().complete("m", { ...req, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    expect(await settles(pending)).toBe("rejected");
    expect(state.sawSignal).toBe(true);
    vi.unstubAllGlobals();
  });
});
