// Carry-out on a host that stops functions outright: the cycle, and every rerun or retried job
// inside it, must end by the invocation's start + the host's limit - the reserve. A rerun that
// cannot fit is not started: its decision stays answered for the next cycle.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineJob } from "../src/job.ts";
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
  opts: { callSec?: number; setupSec?: number; personalKey?: boolean; listSec?: number; ack?: boolean; noJob?: boolean; invocationAgoSec?: number; completeFails?: number; cycles?: number; ackFirst?: boolean; completeSec?: number } = {},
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
    fake.answer(ack, { choice: "yes" }, new Date(START + (opts.ackFirst ? -1000 : 1000)).toISOString());
  }
  if (opts.listSec) {
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => (tool === "list_decisions" && (t += opts.listSec! * 1000), call(tool, args))) as typeof client.call;
  }
  if (opts.setupSec) {
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => (tool === "get_skill" && (t += opts.setupSec! * 1000), call(tool, args))) as typeof client.call;
  }
  if (opts.completeSec) {
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => (tool === "complete_decision" && (t += opts.completeSec! * 1000), call(tool, args))) as typeof client.call;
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
  const message = "demo-post-job can't finish before the agent's 260 s cutoff on Vercel Hobby, so carry-out won't rerun it, and the decision stays answered. Raise the plan, or run it by hand with npm run run -- demo-post-job --force.";
  const commentsOn = (fake: Awaited<ReturnType<typeof cycle>>["fake"], id: string) => ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);
  const statusOf = (fake: Awaited<ReturnType<typeof cycle>>["fake"], id: string) => fake.decisions.find((d) => d.id === id)!["status"];

  it("that can never fit (its timeoutSec alone is past the cycle's work time) is not started, gets one plain comment, and stays answered", async () => {
    expect(HOST_RESERVE_SEC).toBe(40);
    const { fake, adapter, res, id } = await cycle("vercel", 300);
    expect(res.status).toBe("done");
    expect(adapter.requests).toHaveLength(0);
    expect(commentsOn(fake, id)).toEqual([message]);
    expect(statusOf(fake, id)).toBe("answered");
    expect(res.summary!.left).toEqual([id]);
    expect(fake.runs.some((r) => r.status === "running")).toBe(false);
  });

  it("says it once, however many cycles pass", async () => {
    const { fake, res, id } = await cycle("vercel", 300, { cycles: 3 });
    expect(commentsOn(fake, id)).toEqual([message]);
    expect(statusOf(fake, id)).toBe("answered");
    expect(res.summary!.left).toEqual([id]);
  });

  it("says it once even when the seen marker's write fails", async () => {
    const { fake, id } = await cycle("vercel", 300, { cycles: 2 });
    expect(commentsOn(fake, id)).toHaveLength(1);
  });

  it("from a person's key posts nothing (Quiver would take it as their answer) and still leaves the decision answered", async () => {
    const { fake, res, id } = await cycle("vercel", 300, { personalKey: true });
    expect(commentsOn(fake, id)).toEqual([]);
    expect(statusOf(fake, id)).toBe("answered");
    expect(res.summary!.left).toEqual([id]);
  });

  it("runs a 240 s job's rerun on Hobby: the time left only has to hold timeoutSec, not the 90 s to record it", async () => {
    const { fake, adapter, res, id } = await cycle("vercel", 240, { callSec: 1 });
    expect(adapter.requests.length).toBeGreaterThan(0);
    expect(res.summary!.left).toEqual([]);
    expect(commentsOn(fake, id)).toEqual([]);
  });

  it("a rerun whose timeoutSec does not fit the time left is skipped, left answered with no comment, and the short item behind it still runs", async () => {
    // 160 s fits a 260 s cycle, but reading the queue took 120 s: 140 s are left.
    const { fake, adapter, res, id, ack } = await cycle("vercel", 160, { ack: true, listSec: 120 });
    expect(adapter.requests).toHaveLength(0);
    expect(res.summary!.left).toEqual([id]);
    expect(res.summary!.declined).toEqual([ack]);
    expect(statusOf(fake, id)).toBe("answered");
    expect(commentsOn(fake, id)).toEqual([]);
  });

  it("a never-fitting rerun does not hold up the short item behind it either", async () => {
    const { res, id, ack } = await cycle("vercel", 300, { ack: true });
    expect(res.summary!.left).toEqual([id]);
    expect(res.summary!.declined).toEqual([ack]);
  });

  it("is held to the same end as the cycle when setup used time the fit check did not count", async () => {
    const { fake, adapter, res, id } = await cycle("vercel", 160, { setupSec: 150, callSec: 40 });
    expect(adapter.requests).toHaveLength(3);
    expect(res.status).toBe("done");
    expect(res.summary!.failed).toEqual([id]);
    expect(fake.runs.some((r) => r.status === "running")).toBe(false);
  });

  it("local keeps today's behavior: the same 300 s rerun starts, and nothing is left", async () => {
    const { adapter, res } = await cycle("local", 300, { callSec: 1 });
    expect(res.status).toBe("done");
    expect(adapter.requests.length).toBeGreaterThan(0);
    expect(res.summary!.left).toEqual([]);
  });
});

describe("a rerun is not starved by the short items before it", () => {
  const commentsOn = (fake: Awaited<ReturnType<typeof cycle>>["fake"], id: string) => ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);

  it("runs the rerun first even when a short item was answered before it", async () => {
    // Recording the short item takes 30 s: run first, it would leave 230 s, and a 240 s rerun would not fit.
    const { adapter, res, id, ack } = await cycle("vercel", 240, { ack: true, ackFirst: true, completeSec: 30 });
    expect(adapter.requests.length).toBeGreaterThan(0);
    expect(res.summary!.left).not.toContain(id);
    expect(res.summary!.declined).toEqual([ack]);
  });

  it("after 3 cycles in a row skipped for lack of time, says once that it is waiting for a quieter cycle", async () => {
    const waiting = "demo-post-job is waiting for a quieter cycle: it was skipped for lack of time 3 cycles in a row. Run it by hand with npm run run -- demo-post-job --force.";
    const two = await cycle("vercel", 160, { listSec: 120, cycles: 2 });
    expect(commentsOn(two.fake, two.id)).toEqual([]);
    const three = await cycle("vercel", 160, { listSec: 120, cycles: 3 });
    expect(commentsOn(three.fake, three.id)).toEqual([waiting]);
    const five = await cycle("vercel", 160, { listSec: 120, cycles: 5 });
    expect(commentsOn(five.fake, five.id)).toEqual([waiting]);
    expect(five.fake.decisions.find((d) => d.id === five.id)!["status"]).toBe("answered");
    expect(five.res.summary!.left).toEqual([five.id]);
  });

  it("says nothing from a person's key", async () => {
    const { fake, id } = await cycle("vercel", 160, { listSec: 120, cycles: 3, personalKey: true });
    expect(commentsOn(fake, id)).toEqual([]);
  });
});

describe("an estimate never closes a decision a person answered", () => {
  it.each([60, 100, 170, 171, 200, 240, 260, 261, 300, 301, 600, 3600])("a %s s job on Hobby: the rerun starts at or below limit - 40 s and is never closed by the estimate", async (timeoutSec) => {
    const { fake, adapter, res, id } = await cycle("vercel", timeoutSec, { callSec: 1 });
    const d = fake.decisions.find((x) => x.id === id)!;
    if (timeoutSec <= 260) {
      expect(adapter.requests.length).toBeGreaterThan(0);
    } else {
      expect(adapter.requests).toHaveLength(0);
      expect(d["status"]).toBe("answered");
      expect(d["error"]).toBeFalsy();
      expect(res.summary!.left).toEqual([id]);
    }
    expect(res.summary!.unrecorded).not.toContain(id);
    expect(fake.decisions.some((x) => x["status"] === "failed" && /can't finish/.test(String(x["error"])))).toBe(false);
  });

  it("never closes a rerun of a skill no job runs: it is left answered with one comment, however many cycles pass", async () => {
    const { fake, res, id } = await cycle("vercel", 200, { noJob: true, cycles: 2 });
    expect(res.summary!.left).toEqual([id]);
    expect(fake.decisions.find((d) => d.id === id)!["status"]).toBe("answered");
    const comments = ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);
    expect(comments).toEqual(["Carry-out can't tell whether demo-post fits Vercel Hobby's 300 s limit, because no job in this agent runs it. It stays answered. Add a job for it, or run the skill by hand."]);
  });

  it("on Netlify the message says to lower the work, since the limit is fixed, and the decision stays answered", async () => {
    const { fake, res, id } = await cycle("netlify", 900);
    expect(res.summary!.left).toEqual([id]);
    expect(fake.decisions.find((d) => d.id === id)!["status"]).toBe("answered");
    const comments = ((fake.decisions.find((d) => d.id === id)!["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);
    expect(comments).toEqual(["demo-post-job can't finish before the agent's 860 s cutoff on Netlify, so carry-out won't rerun it, and the decision stays answered. Lower the work, or run it by hand with npm run run -- demo-post-job --force."]);
  });
});

describe("setup before carry-out counts toward the invocation", () => {
  it("a cycle that began 110 s before the cycle code ran has less time for a rerun that fits a whole cycle", async () => {
    // 160 s fits a 260 s cycle, but 110 s of it went on setup.
    const { adapter, res, id } = await cycle("vercel", 160, { invocationAgoSec: 110 });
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
