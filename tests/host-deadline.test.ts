// One deadline per run, counted from the start of the invocation and cut short of the host's
// function limit by a reserve, so a slow run ends itself (and calls run_finished) before the
// platform kills the function. Clocks here are fake: a scripted model call advances them.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { doctor, type Check } from "../src/commands/doctor.ts";
import { TimeoutError } from "../src/errors.ts";
import { Gateway } from "../src/gateway/index.ts";
import { defineJob, type JobDefinition } from "../src/job.ts";
import { COMPLETION_SEC, HOST_RESERVE_SEC, hostFunctionLimit, recommendedTimeoutSec } from "../src/hosts/function-limit.ts";
import { HostDeadlineError, RunDeadline } from "../src/runner/deadline.ts";
import { failureSummary } from "../src/runner/failure.ts";
import { vercelPlan } from "../src/hosts/vercel/install.ts";
import { runJob } from "../src/runner/index.ts";
import { agentLoop } from "../src/runner/loop.ts";
import { ToolRegistry } from "../src/runner/tools.ts";
import type { ProviderResult } from "../src/gateway/types.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { agentQuiver, doctorFetch, factoryFor, fakeQuiver, finish, makeConfig, ROOT, ScriptedAdapter, text, toolCall, judge, type Script } from "./helpers.ts";

afterAll(() => rmSync(join(ROOT, "runs-test"), { recursive: true, force: true }));

const START = Date.parse("2026-11-27T10:00:00.000Z");

/** A clock a scripted model call moves forward, the way a slow call would. */
function clock() {
  let t = START;
  return { now: () => new Date(t), advance: (sec: number) => void (t += sec * 1000), elapsedSec: () => (t - START) / 1000 };
}
type Clock = ReturnType<typeof clock>;

/** A script entry that takes `sec` seconds before it answers. */
const after = (c: Clock, sec: number, result: ProviderResult): Script => () => (c.advance(sec), result);

const job = (timeoutSec: number) =>
  defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec, hosted: true });

async function runOn(host: "vercel" | "railway" | "local" | "netlify", c: Clock, script: Script[], timeoutSec: number, fallback?: Script) {
  const { fake, client } = await fakeQuiver();
  const adapter = new ScriptedAdapter(script, fallback);
  const config = makeConfig({ host });
  const out = await runJob({ job: job(timeoutSec) }, { config, quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: c.now, env: {} });
  return { fake, adapter, out };
}

const notes = (out: Awaited<ReturnType<typeof runOn>>["out"]) => (out.finding?.noted ?? []).map((n) => n.metric);

describe("the reserve and the host's limit", () => {
  it("is a named reserve of 30 to 45 s, and only hosts that stop the function have a limit", () => {
    expect(HOST_RESERVE_SEC).toBeGreaterThanOrEqual(30);
    expect(HOST_RESERVE_SEC).toBeLessThanOrEqual(45);
    expect(hostFunctionLimit(makeConfig({ host: "vercel" }))).toEqual({ sec: 300, label: "Vercel Hobby", canRaise: true });
    expect(hostFunctionLimit(makeConfig({ host: "vercel", vercel: { plan: "pro" } }))).toEqual({ sec: 800, label: "Vercel Pro", canRaise: true });
    expect(hostFunctionLimit(makeConfig({ host: "vercel", vercel: { plan: "enterprise" } }))).toEqual({ sec: 800, label: "Vercel Enterprise", canRaise: true });
    expect(hostFunctionLimit(makeConfig({ host: "netlify" }))).toEqual({ sec: 900, label: "Netlify", canRaise: false });
    expect(hostFunctionLimit(makeConfig({ host: "railway" }))).toBeUndefined();
    expect(hostFunctionLimit(makeConfig({ host: "local" }))).toBeUndefined();
  });
});

describe("RunDeadline", () => {
  const host = { sec: 300, label: "Vercel Hobby", canRaise: true };
  const at = (startedAt: number, timeoutSec: number, h?: typeof host) => new RunDeadline({ startedAt, timeoutSec, ...(h ? { host: h } : {}), now: () => START });

  it("is the earlier of the job's timeout and the host's limit less the reserve, from the invocation start", () => {
    expect(at(START, 300, host).at).toBe(START + (300 - HOST_RESERVE_SEC) * 1000);
    expect(at(START, 120, host).at).toBe(START + 120_000);
    expect(at(START, 120, host).hostBound).toBe(false);
    expect(at(START, 300, host).hostBound).toBe(true);
  });

  it("is only the job's timeout where nothing stops the function", () => {
    expect(at(START, 300).at).toBe(START + 300_000);
    expect(at(START, 300).hostBound).toBe(false);
  });

  it("says plainly where and why the run stopped", () => {
    const err = at(START, 300, host).stopError("agent-loop");
    expect(err).toBeInstanceOf(HostDeadlineError);
    expect(err).toBeInstanceOf(TimeoutError);
    expect(err.message).toBe("Stopped at drafting: the job ran out of time (Vercel Hobby allows 300 s). Raise the plan or lower the work.");
    expect(at(START, 900, { sec: 900, label: "Netlify", canRaise: false }).stopError("agent-loop").message).toBe("Stopped at drafting: the job ran out of time (Netlify allows 900 s). Lower the work or run it elsewhere.");
    expect(at(START, 120, host).stopError("score").message).toBe("Stopped at scoring: the job ran out of time (its timeoutSec of 120 s). Raise timeoutSec or lower the work.");
  });
});

describe("a hosted run that would outlast the host's limit", () => {
  it("on Vercel Hobby with timeoutSec 300, stops before the model call that would pass 300 s less the reserve, and calls run_finished", async () => {
    const c = clock();
    // Each model call takes 90 s: the third ends at 270 s, past the 260 s the run may use.
    const { fake, adapter, out } = await runOn("vercel", c, [], 300, () => (c.advance(90), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })));
    expect(adapter.requests).toHaveLength(3);
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("Stopped at drafting: the job ran out of time (Vercel Hobby allows 300 s). Raise the plan or lower the work.");
    const run = fake.runs[0]!;
    // run_finished was called: the run is not left "running" until its lock lapses.
    expect(run.status).toBe("failed");
    expect(run.error).toBe(out.reason);
    expect((run.summary as { line: string }).line).toBe(`${out.reason}`);
    // The run says what it saved before it stopped.
    expect(notes(out).some((n) => /Saved .*Check it in Quiver/.test(n))).toBe(true);
    // A forced rerun is not refused as locked.
    expect(fake.runStarted("demo-post-job", 300, true).refused).toBeUndefined();
  });

  it("measures from when the run started, not from after setup: slow setup shortens the loop", async () => {
    const c = clock();
    const { fake, client } = await fakeQuiver();
    // Setup (the skill load) takes 200 s on the fake clock.
    const realCall = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => {
      if (tool === "get_skill") c.advance(200);
      return realCall(tool, args);
    }) as typeof client.call;
    const adapter = new ScriptedAdapter([], () => (c.advance(30), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })));
    const out = await runJob({ job: job(300) }, { config: makeConfig({ host: "vercel" }), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: c.now, env: {} });
    // 200 s gone before the loop: two 30 s calls reach 260 s, and no third call starts.
    expect(adapter.requests.length).toBeLessThanOrEqual(2);
    expect(out.status).toBe("failed");
    expect(fake.runs[0]!.status).toBe("failed");
  });

  it("a short timeoutSec still wins over the host: its own message names the timeout", async () => {
    const c = clock();
    const { out } = await runOn("vercel", c, [], 60, () => (c.advance(40), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })));
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("Stopped at drafting: the job ran out of time (its timeoutSec of 60 s). Raise timeoutSec or lower the work.");
  });

  it("a Netlify run is held to its 900 s limit the same way", async () => {
    const c = clock();
    const { out } = await runOn("netlify", c, [], 900, () => (c.advance(300), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })));
    expect(out.status).toBe("failed");
    expect(out.reason).toContain("(Netlify allows 900 s)");
  });

  it("a run that fits finishes as it always did", async () => {
    const c = clock();
    const { out, fake } = await runOn("vercel", c, [after(c, 20, finish({ output: "Relaywire replays any event.", headline: "1 draft", line: "One draft." })), after(c, 10, judge([5, 4])), after(c, 10, text("1. Name the proof point."))], 300);
    expect(out.status).toBe("done");
    expect(notes(out).filter((n) => /ran out of time|Skipped/.test(n))).toEqual([]);
    expect(fake.runs[0]!.status).toBe("done");
  });
});

describe("a slow run keeps its best draft", () => {
  it("skips the redraft when the time left is less than the first draft and score took, and says so", async () => {
    const c = clock();
    // draft 100 s + score 60 s = 160 s; 100 s left of the 260 s, and a redraft needs about 160.
    const { adapter, out, fake } = await runOn("vercel", c, [
      after(c, 100, finish({ output: "A seamless post.", headline: "1 draft", line: "One draft." })),
      after(c, 60, judge([1, 1], true)),
      after(c, 20, text("1. Still thin.")),
    ], 300);
    expect(out.status).toBe("done");
    expect(adapter.requests.filter((r) => r.req.purpose === "agent-loop")).toHaveLength(1);
    expect(adapter.requests.filter((r) => r.req.purpose === "score")).toHaveLength(1);
    expect(notes(out)).toContain("Skipped the redraft: too little time left before Vercel Hobby's 300 s limit. This is the first draft; check it before you use it.");
    // The first draft still goes to a person, who is told to say no to a draft this weak.
    expect(fake.decisions).toHaveLength(1);
    expect(fake.decisions[0]!["recommend"]).toBe("no");
    expect(fake.runs[0]!.status).toBe("done");
  });

  it("redrafts when there is time", async () => {
    const c = clock();
    const { adapter, out } = await runOn("vercel", c, [
      after(c, 20, finish({ output: "A seamless post." })),
      after(c, 10, judge([1, 1], true)),
      after(c, 20, finish({ output: "Relaywire replays any event." })),
      after(c, 10, judge([2, 1])),
      after(c, 10, text("1. Still thin.")),
    ], 300);
    expect(out.status).toBe("done");
    expect(adapter.requests.filter((r) => r.req.purpose === "score")).toHaveLength(2);
    expect(notes(out).filter((n) => /Skipped/.test(n))).toEqual([]);
  });

  it("skips the review when there is not time for one, and still raises the decision", async () => {
    const c = clock();
    // draft 100 s + score 100 s leaves 60 s of 260 s: a review takes about as long as the score did.
    const { adapter, out, fake } = await runOn("vercel", c, [
      after(c, 100, finish({ output: "Relaywire replays any event.", headline: "1 draft", line: "One draft." })),
      after(c, 100, judge([5, 4])),
    ], 300);
    expect(out.status).toBe("done");
    expect(adapter.requests.some((r) => r.req.purpose === "review")).toBe(false);
    expect(notes(out)).toContain("Skipped the review: too little time left before Vercel Hobby's 300 s limit. The decision has no second opinion.");
    expect(fake.decisions).toHaveLength(1);
  });

  it("keeps the first draft when the redraft itself runs out of time", async () => {
    const c = clock();
    // Estimated to fit (draft 40 s + score 10 s, 210 s left), but the redraft's calls take 110 s each.
    const { out, fake } = await runOn("vercel", c, [
      after(c, 40, finish({ output: "A seamless post." })),
      after(c, 10, judge([1, 1], true)),
    ], 300, () => (c.advance(110), toolCall("save_artifact", { type: "social_content", title: "Redraft", content: "More" })));
    expect(out.status).toBe("done");
    expect(notes(out)).toContain("The redraft ran out of time before Vercel Hobby's 300 s limit and was dropped. The first draft is what the decision shows; check the saved draft in Quiver.");
    expect(fake.decisions).toHaveLength(1);
    expect(fake.runs[0]!.status).toBe("done");
  });
});

describe("hosts with no function limit keep today's behavior", () => {
  it.each(["local", "railway"] as const)("%s: the same slow loop that fails on Vercel Hobby finishes", async (host) => {
    const slow = (c: Clock): Script[] => [
      () => (c.advance(100), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })),
      () => (c.advance(100), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })),
      () => (c.advance(100), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })),
      finish({ output: "Relaywire replays any event.", headline: "1 draft", line: "One draft." }),
      judge([5, 4]),
      text("1. Name the proof point."),
    ];
    const c1 = clock();
    const hosted = await runOn("vercel", c1, slow(c1), 300);
    expect(hosted.out.status).toBe("failed");
    const c2 = clock();
    const { out } = await runOn(host, c2, slow(c2), 300);
    expect(out.status).toBe("done");
    expect(notes(out).filter((n) => /ran out of time|Skipped/.test(n))).toEqual([]);
  });

  it("local: a job's own timeoutSec still ends the loop with the old message", async () => {
    const c = clock();
    const { out } = await runOn("local", c, [], 250, () => (c.advance(100), toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" })));
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("job timeout reached after 3 turns");
  });
});

describe("the loop and the failure it leaves", () => {
  const deadline = new RunDeadline({ startedAt: START, timeoutSec: 300, host: { sec: 300, label: "Vercel Hobby", canRaise: true }, now: () => START });

  it("stops between tool calls once the time is gone, but still lets finish through", async () => {
    let t = 0;
    const executed: string[] = [];
    const registry = new ToolRegistry();
    registry.add({ name: "slow", description: "d", inputSchema: {} }, async () => {
      t += 100;
      executed.push("slow");
      return "ok";
    });
    const calls = { text: "", usage: { inputTokens: 1, outputTokens: 1 }, stopReason: "tool_use", toolCalls: [{ id: "1", name: "slow", input: {} }, { id: "2", name: "slow", input: {} }] };
    const gw = new Gateway({ config: makeConfig(), adapterFactory: factoryFor(new ScriptedAdapter([calls])) });
    await expect(agentLoop({ gateway: gw, registry, system: "s", user: "u", deadline: 50, now: () => t, onTimeout: () => deadline.stopError("agent") })).rejects.toBeInstanceOf(HostDeadlineError);
    expect(executed).toEqual(["slow"]);
  });

  it("tells a person the host's limit was the cause, not that the timeout should be raised", () => {
    const summary = failureSummary("agent", deadline.stopError("agent-loop"));
    expect(summary).toMatch(/^The run stopped at the drafting step so it could finish cleanly before its time ran out\. The job ran out of time \(Vercel Hobby allows 300 s\)\. Raise the plan or lower the work\. A retry would run into the same limit/);
    expect(summary).not.toMatch(/raise the job's timeout/);
  });
});

describe("the gateway holds every model call to the deadline", () => {
  const config = makeConfig();
  const limit = (ms: number) => ({ remainingMs: () => ms, stopError: (purpose: string) => new HostDeadlineError(`stopped at ${purpose}`) });

  it("does not make a call when no time is left", async () => {
    const adapter = new ScriptedAdapter([text("x")]);
    const gw = new Gateway({ config, adapterFactory: factoryFor(adapter), callLimit: limit(0) });
    await expect(gw.complete({ tier: "draft", system: "s", messages: [], purpose: "score" })).rejects.toThrow("stopped at score");
    expect(adapter.requests).toHaveLength(0);
  });

  it("aborts a call that is still running when the time is up, and tells the provider's request to stop", async () => {
    let seen: AbortSignal | undefined;
    const hanging = { complete: (_m: string, req: { signal?: AbortSignal }) => new Promise<never>(() => (seen = req.signal)) };
    const gw = new Gateway({ config, adapterFactory: () => hanging as never, callLimit: limit(30) });
    const started = Date.now();
    await expect(gw.complete({ tier: "draft", system: "s", messages: [], purpose: "agent-loop" })).rejects.toBeInstanceOf(HostDeadlineError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(seen?.aborted).toBe(true);
  });

  it("leaves calls alone with no limit (local, Railway) and when plenty of time is left", async () => {
    const adapter = new ScriptedAdapter([text("a"), text("b")]);
    const none = new Gateway({ config, adapterFactory: factoryFor(adapter) });
    expect((await none.complete({ tier: "draft", system: "s", messages: [] })).text).toBe("a");
    expect(adapter.requests[0]!.req.signal).toBeUndefined();
    const roomy = new Gateway({ config, adapterFactory: factoryFor(adapter), callLimit: limit(60_000) });
    expect((await roomy.complete({ tier: "draft", system: "s", messages: [] })).text).toBe("b");
  });
});

describe("doctor: hosted job timeouts against the host's limit", () => {
  const SECRET = "c".repeat(64);
  const stock = (name: string, timeoutSec: number, extra: Partial<JobDefinition> = {}) =>
    defineJob({ name, skill: "demo-report", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec, hosted: true, ...extra });
  const timeouts = async (config: ReturnType<typeof makeConfig>, jobs: JobDefinition[]): Promise<Check[]> => {
    const { client } = await agentQuiver();
    const checks = await doctor(config, jobs, { connectQuiver: async () => client, fetch: doctorFetch(), env: { CRON_SECRET: SECRET }, which: () => true });
    return checks.filter((x) => x.name === "job timeouts");
  };
  const level = async (config: ReturnType<typeof makeConfig>, timeoutSec: number, extra: Partial<JobDefinition> = {}) =>
    (await timeouts(config, [stock("j", timeoutSec, extra)])).map((x) => x.level);

  it.each([
    ["hobby", 300],
    ["pro", 800],
    ["enterprise", 800],
  ] as const)("Vercel %s: scheduled runs are ok up to the limit less the reserve, a warning up to the limit, a failure above", async (plan, limitSec) => {
    const config = makeConfig({ host: "vercel", vercel: { plan } });
    const safe = limitSec - HOST_RESERVE_SEC;
    expect(await level(config, safe)).toEqual(["ok"]);
    expect(await level(config, safe + 1)).toEqual(["warn"]);
    expect(await level(config, limitSec)).toEqual(["warn"]);
    expect(await level(config, limitSec + 1)).toEqual(["fail"]);
  });

  it("Netlify is held to its 900 s the same way", async () => {
    const config = makeConfig({ host: "netlify" });
    expect(await level(config, 860)).toEqual(["ok"]);
    expect(await level(config, 861)).toEqual(["warn"]);
    expect(await level(config, 900)).toEqual(["warn"]);
    expect(await level(config, 901)).toEqual(["fail"]);
  });

  it("a stock 240 s job on Hobby gets no scheduled-run warning", async () => {
    expect(await level(makeConfig({ host: "vercel" }), 240)).toEqual(["ok"]);
    expect(await level(makeConfig({ host: "vercel" }), 171)).toEqual(["ok"]);
  });

  it("local and Railway have no limit to check, and hosted: false jobs are left out", async () => {
    expect(await timeouts(makeConfig({ host: "local" }), [stock("j", 3600)])).toEqual([]);
    expect(await timeouts(makeConfig({ host: "railway" }), [stock("j", 3600)])).toEqual([]);
    expect(await timeouts(makeConfig({ host: "vercel" }), [stock("j", 3600, { hosted: false })])).toEqual([expect.objectContaining({ level: "ok" })]);
  });

  it("words the warning for a client: what happens, and what to set, without the carry-out number", async () => {
    expect(recommendedTimeoutSec({ sec: 300, label: "Vercel Hobby", canRaise: true })).toBe(260);
    const [warn] = await timeouts(makeConfig({ host: "vercel" }), [stock("social-pipeline", 300)]);
    expect(warn!.detail).toBe(
      `social-pipeline may run 300 s, but Vercel Hobby stops functions at 300 s. The agent stops a run ${HOST_RESERVE_SEC} s before that to finish cleanly, so a run still going at 260 s ends early with a note instead of finishing its work. Set the job's timeoutSec to 260 or less, or set ARTEMIS_VERCEL_PLAN=pro if the team is on Pro or Enterprise. Carry-out won't rerun it while timeoutSec is above 260.`,
    );
    const [fail] = await timeouts(makeConfig({ host: "vercel" }), [stock("social-pipeline", 600)]);
    expect(fail!.detail).toBe("social-pipeline may run 600 s, but Vercel Hobby stops functions at 300 s, so a long run is cut off. Set the job's timeoutSec to 260 or less, or set ARTEMIS_VERCEL_PLAN=pro if the team is on Pro or Enterprise. Carry-out won't rerun it while timeoutSec is above 260.");
    for (const x of [warn!, fail!]) expect(x.detail).not.toMatch(/170/);
  });

  const reruns = async (config: ReturnType<typeof makeConfig>, jobs: JobDefinition[]) => {
    const { client } = await agentQuiver();
    const checks = await doctor(config, jobs, { connectQuiver: async () => client, fetch: doctorFetch(), env: { CRON_SECRET: SECRET }, which: () => true });
    return checks.filter((x) => x.name === "carry-out reruns");
  };
  const hobby = makeConfig({ host: "vercel" });

  it("reports carry-out reruns as one ok line per host, never one per job, naming the jobs that run when the cycle has room", async () => {
    const lines = await reruns(hobby, [stock("daily-review", 240), stock("social-pipeline", 240), stock("quick", 100)]);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("ok");
    expect(lines[0]!.detail).toBe("reruns of daily-review, social-pipeline run when the cycle has their timeoutSec free; carry-out is sure of time to record them at \u2264 170 s");
    const plain = await reruns(hobby, [stock("quick", 100)]);
    expect(plain.map((x) => x.level)).toEqual(["ok"]);
    expect(plain[0]!.detail).not.toMatch(/quick/);
    expect((await reruns(makeConfig({ host: "netlify" }), [stock("a", 800)]))[0]!.detail).toMatch(/^reruns of a run when .* \u2264 770 s$/);
    expect(await reruns(makeConfig({ host: "local" }), [stock("a", 3600)])).toEqual([]);
  });

  it("leaves jobs above the limit less the reserve out of the reruns line: their own WARN or FAIL carries the caveat", async () => {
    const jobs = [stock("tight", 280), stock("over", 400), stock("mid", 200)];
    const lines = await reruns(hobby, jobs);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.detail).toMatch(/^reruns of mid run/);
    for (const name of ["tight", "over"]) expect(lines[0]!.detail).not.toContain(name);
    const checks = await timeouts(hobby, jobs);
    for (const c of checks) expect(c.detail).toContain("Carry-out won't rerun it while timeoutSec is above 260.");
  });

  it("a fresh Hobby template with stock jobs at 240 s shows no WARN or FAIL from these checks", async () => {
    const { client } = await agentQuiver();
    const checks = await doctor(hobby, [stock("daily-review", 240), stock("social-pipeline", 240)], { connectQuiver: async () => client, fetch: doctorFetch(), env: { CRON_SECRET: SECRET }, which: () => true });
    expect(checks.filter((x) => (x.name === "job timeouts" || x.name === "carry-out reruns") && x.level !== "ok")).toEqual([]);
  });

  it("reports each job on its own level", async () => {
    const checks = await timeouts(makeConfig({ host: "vercel" }), [stock("fine", 120), stock("tight", 280), stock("over", 400)]);
    expect(checks.map((x) => [x.detail.split(" ")[0], x.level])).toEqual([
      ["tight", "warn"],
      ["over", "fail"],
    ]);
  });
});

describe("schedule install notes the same warning as doctor", () => {
  const summer = new Date("2026-07-01T12:00:00Z");
  const plan = (config: ReturnType<typeof makeConfig>, timeoutSec: number) =>
    vercelPlan(config, [defineJob({ name: "social-pipeline", skill: "demo-post", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec, hosted: true })], { cwd: "/p", now: summer, uninstall: false }).notes;

  it("notes what doctor says, in doctor's words: the scheduled-run warning, and the reruns line as one note", async () => {
    const config = makeConfig({ host: "vercel" });
    const { client } = await agentQuiver();
    const doctorSays = async (timeoutSec: number) => {
      const jobs = [defineJob({ name: "social-pipeline", skill: "demo-post", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec, hosted: true })];
      const checks = await doctor(config, jobs, { connectQuiver: async () => client, fetch: doctorFetch(), env: { CRON_SECRET: "c".repeat(64) }, which: () => true });
      return checks.filter((c) => (c.name === "job timeouts" || c.name === "carry-out reruns") && (c.level !== "ok" || /^reruns of/.test(c.detail))).map((c) => c.detail);
    };
    for (const timeoutSec of [171, 240, 261, 300, 301, 600]) {
      const said = await doctorSays(timeoutSec);
      expect(said.length).toBeGreaterThan(0);
      for (const d of said) expect(plan(config, timeoutSec)).toContain(d);
    }
    // Above the limit less the reserve the caveat rides on the WARN or FAIL, with no reruns line.
    expect(plan(config, 300).filter((n) => /^reruns of/.test(n))).toEqual([]);
    expect(plan(config, 240).filter((n) => /^reruns of/.test(n))).toHaveLength(1);
  });

  it("says nothing about scheduled runs at or below the limit less the reserve, and recommends no 170", () => {
    expect(plan(makeConfig({ host: "vercel" }), 260).filter((n) => /may run/.test(n))).toEqual([]);
    expect(plan(makeConfig({ host: "vercel", vercel: { plan: "pro" } }), 760).filter((n) => /may run/.test(n))).toEqual([]);
    expect(plan(makeConfig({ host: "vercel" }), 240).filter((n) => /may run/.test(n))).toEqual([]);
    expect(plan(makeConfig({ host: "vercel" }), 600).join(" ")).not.toMatch(/timeoutSec to 170/);
  });
});
