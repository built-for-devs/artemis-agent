// Carry-out on a host that stops functions outright: the cycle, and every rerun or retried job
// inside it, must end by the invocation's start + the host's limit - the reserve. A rerun that
// cannot fit is not started: its decision stays answered for the next cycle.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineJob } from "../src/job.ts";
import { doctor } from "../src/commands/doctor.ts";
import { HOST_RESERVE_SEC } from "../src/hosts/function-limit.ts";
import { runJob } from "../src/runner/index.ts";
import { runCarryoutCycle } from "../src/runtime.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { agentQuiver, doctorFetch, factoryFor, fakeQuiver, makeConfig as baseConfig, ScriptedAdapter, toolCall } from "./helpers.ts";

const LOGS = mkdtempSync(join(tmpdir(), "artemis-carryout-deadline-"));
const makeConfig: typeof baseConfig = (overrides = {}) => baseConfig({ logs: { dir: LOGS }, ...overrides });
afterAll(() => rmSync(LOGS, { recursive: true, force: true }));

const START = Date.parse("2026-11-27T10:00:00.000Z");
const job = (timeoutSec: number) => defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec, hosted: true });
const slowCall = () => toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" });

/** One answered decision that reruns demo-post, then a carry-out cycle on `host`. */
async function cycle(
  host: "vercel" | "local" | "netlify",
  timeoutSec: number,
  opts: { callSec?: number; setupSec?: number; personalKey?: boolean; listSec?: number; ack?: boolean; noJob?: boolean; invocationAgoSec?: number; completeFails?: number; cycles?: number } = {},
) {
  let t = START;
  const clock = () => new Date(t);
  const { fake, client } = await (opts.personalKey ? fakeQuiver({ now: clock }) : agentQuiver({ now: clock }));
  const id = await client.createDecision({ type: "yes_with_changes", question: "Edit?", idempotency_key: "rerun-1", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
  fake.answer(id, { note: "Shorter" }, new Date(START).toISOString());
  // A short item answered after the rerun: carry-out must still reach it.
  let ack: string | undefined;
  if (opts.ack) {
    ack = await client.createDecision({ type: "yes_no", question: "Noted?", idempotency_key: "ack", created_by: "artemis:x", action: { skill: "artemis:acknowledge", params: {} } });
    fake.answer(ack, { choice: "yes" }, new Date(START + 1000).toISOString());
  }
  if (opts.listSec) {
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => (tool === "list_decisions" && (t += opts.listSec! * 1000), call(tool, args))) as typeof client.call;
  }
  if (opts.setupSec) {
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => (tool === "get_skill" && (t += opts.setupSec! * 1000), call(tool, args))) as typeof client.call;
  }
  if (opts.completeFails) fake.transient.set("complete_decision", { message: "boom", times: opts.completeFails });
  const adapter = new ScriptedAdapter([], () => ((t += (opts.callSec ?? 1) * 1000), slowCall()));
  const once = () =>
    runCarryoutCycle(makeConfig({ host }), {
      quiver: client,
      jobs: opts.noJob ? new Map() : new Map([["demo-post-job", job(timeoutSec)]]),
      adapterFactory: factoryFor(adapter),
      sink: new MemorySink(),
      env: {},
      now: clock,
      sleep: async () => undefined,
      results: new Map(),
      ...(opts.invocationAgoSec ? { invocationStartedAt: START - opts.invocationAgoSec * 1000 } : {}),
    });
  let res = await once();
  for (let i = 1; i < (opts.cycles ?? 1); i += 1) {
    t += 15 * 60_000;
    res = await once();
  }
  return { fake, adapter, res, id, ack };
}

describe("a carry-out rerun on a host with a function limit", () => {
  const message = "demo-post-job can't finish within Vercel Hobby's 300 s limit, so it won't run from carry-out. Raise the plan, or run it by hand with npm run run -- demo-post-job --force.";
  const commentsOn = (fake: Awaited<ReturnType<typeof cycle>>["fake"], id: string) => ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);

  it("that can never fit (its estimate is past the limit less the reserve) is not started, and is closed with one plain comment", async () => {
    // 200 s of work and 90 s to record it is 290 s: inside Hobby's 300 s, but past 300 - 40 in any cycle.
    expect(HOST_RESERVE_SEC).toBe(40);
    const { fake, adapter, res, id } = await cycle("vercel", 200);
    expect(res.status).toBe("done");
    expect(adapter.requests).toHaveLength(0);
    expect(commentsOn(fake, id)).toEqual([message]);
    const closed = fake.decisions.find((d) => d.id === id)!;
    expect(closed["status"]).toBe("failed");
    expect(String(closed["error"])).toBe(message);
    expect(res.summary!.refused).toEqual([id]);
    expect(res.summary!.left).toEqual([]);
    expect(fake.runs.some((r) => r.status === "running")).toBe(false);
  });

  it("closes a too-long rerun without a comment from a person's key, which Quiver would take as an answer", async () => {
    const { fake, res, id } = await cycle("vercel", 200, { personalKey: true });
    expect(commentsOn(fake, id)).toEqual([]);
    expect(fake.decisions.find((d) => d.id === id)!["status"]).toBe("failed");
    expect(res.summary!.refused).toEqual([id]);
  });

  it("a rerun that fits a whole cycle but not the time left is skipped, left answered, and the short item behind it still runs", async () => {
    // 160 + 90 = 250 s fits a 260 s cycle, but reading the queue took 30 s: 230 s are left.
    const { fake, adapter, res, id, ack } = await cycle("vercel", 160, { ack: true, listSec: 30 });
    expect(adapter.requests).toHaveLength(0);
    expect(res.summary!.left).toEqual([id]);
    expect(res.summary!.declined).toEqual([ack]);
    expect(res.summary!.refused).toEqual([]);
    expect(fake.decisions.find((d) => d.id === id)!["status"]).toBe("answered");
    expect(commentsOn(fake, id)).toEqual([]);
  });

  it("a too-long rerun does not hold up the short item behind it either", async () => {
    const { res, id, ack } = await cycle("vercel", 200, { ack: true });
    expect(res.summary!.refused).toEqual([id]);
    expect(res.summary!.declined).toEqual([ack]);
  });

  it("is held to the same end as the cycle when setup used time the fit check did not count", async () => {
    // Fits at the start (160 + 90 <= 260), but loading the skill takes 150 s. Each model call is 40 s.
    const { fake, adapter, res, id } = await cycle("vercel", 160, { setupSec: 150, callSec: 40 });
    // Calls end at 190, 230 and 270 s; a fourth would start past 260 s, so it never does.
    expect(adapter.requests).toHaveLength(3);
    expect(res.status).toBe("done");
    expect(res.summary!.failed).toEqual([id]);
    expect(fake.runs.some((r) => r.status === "running")).toBe(false);
  });

  it("local keeps today's behavior: the same 200 s rerun starts, and nothing is refused", async () => {
    const { adapter, res } = await cycle("local", 200, { callSec: 1 });
    expect(res.status).toBe("done");
    expect(adapter.requests.length).toBeGreaterThan(0);
    expect(res.summary!.refused).toEqual([]);
  });
});

describe("what doctor calls fine is never closed", () => {
  const sweep = [100, 170, 171, 200, 300, 301, 600];
  it.each(sweep)("a %s s job on Hobby: closed by carry-out exactly when doctor does not call it ok", async (timeoutSec) => {
    const { client } = await agentQuiver();
    const config = makeConfig({ host: "vercel" });
    const checks = await doctor(config, [job(timeoutSec)], { connectQuiver: async () => client, fetch: doctorFetch(), env: { CRON_SECRET: "c".repeat(64) }, which: () => true });
    const level = checks.find((c) => c.name === "job timeouts")!.level;
    const { res, id } = await cycle("vercel", timeoutSec);
    expect(res.summary!.refused.includes(id)).toBe(level !== "ok");
  });

  it("never closes a rerun of a skill no job runs: it is left answered with one comment, however many cycles pass", async () => {
    const { fake, res, id } = await cycle("vercel", 200, { noJob: true, cycles: 2 });
    expect(res.summary!.refused).toEqual([]);
    expect(res.summary!.left).toEqual([id]);
    expect(fake.decisions.find((d) => d.id === id)!["status"]).toBe("answered");
    const comments = ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);
    expect(comments).toEqual(["Carry-out can't tell whether demo-post fits Vercel Hobby's 300 s limit, because no job in this agent runs it. It stays answered. Add a job for it, or run the skill by hand."]);
  });
});

describe("carry-out says it once, even when closing the decision fails", () => {
  it("posts the comment one time across cycles when complete_decision fails after it", async () => {
    // Two failed completions use up the first cycle's tries; the next cycle's succeeds.
    const { fake, id } = await cycle("vercel", 200, { completeFails: 2, cycles: 2 });
    const comments = ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);
    expect(comments).toHaveLength(1);
    expect(fake.decisions.find((d) => d.id === id)!["status"]).toBe("failed");
  });

  it("on Netlify the message says to lower the work, since the limit is fixed", async () => {
    const { fake, res, id } = await cycle("netlify", 900);
    expect(res.summary!.refused).toEqual([id]);
    const comments = ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);
    expect(comments).toEqual(["demo-post-job can't finish within Netlify's 900 s limit, so it won't run from carry-out. Lower the work, or run it by hand with npm run run -- demo-post-job --force."]);
  });
});

describe("setup before carry-out counts toward the invocation", () => {
  it("a cycle that began 100 s before the cycle code ran has less time for a rerun that fits a whole cycle", async () => {
    // 160 + 90 = 250 s fits a 260 s cycle, but 100 s of it went on setup.
    const { adapter, res, id } = await cycle("vercel", 160, { invocationAgoSec: 100 });
    expect(adapter.requests).toHaveLength(0);
    expect(res.summary!.left).toEqual([id]);
  });

  it("holds short items to the host's limit less the time the last write needs, so an item at the very end is left", async () => {
    // The invocation started 285 s ago: 15 s from the kill, 5 s past what the last write keeps. An
    // acknowledge's worst case (its calls and three tries to record it) does not fit in that.
    const { res, ack } = await cycle("vercel", 160, { invocationAgoSec: 285, ack: true });
    expect(res.summary!.declined).toEqual([]);
    expect(res.summary!.left).toContain(ack);
  });
});

describe("a job run inside carry-out", () => {
  it("counts the host's limit from the invocation's start, not from the job's own start", async () => {
    let t = START;
    const { fake, client } = await agentQuiver({ now: () => new Date(t) });
    const adapter = new ScriptedAdapter([], () => ((t += 40_000), slowCall()));
    const out = await runJob(
      { job: job(300) },
      // The invocation started 200 s ago: 60 s of the 260 remain, so two 40 s calls are the most.
      { config: makeConfig({ host: "vercel" }), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: () => new Date(t), env: {}, invocationStartedAt: START - 200_000 },
    );
    expect(adapter.requests).toHaveLength(2);
    expect(out.status).toBe("failed");
    expect(fake.runs.at(-1)!.status).toBe("failed");
  });
});
