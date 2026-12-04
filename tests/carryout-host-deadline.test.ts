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
import { agentQuiver, factoryFor, makeConfig as baseConfig, ScriptedAdapter, toolCall } from "./helpers.ts";

const LOGS = mkdtempSync(join(tmpdir(), "artemis-carryout-deadline-"));
const makeConfig: typeof baseConfig = (overrides = {}) => baseConfig({ logs: { dir: LOGS }, ...overrides });
afterAll(() => rmSync(LOGS, { recursive: true, force: true }));

const START = Date.parse("2026-11-27T10:00:00.000Z");
const job = (timeoutSec: number) => defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec, hosted: true });
const slowCall = () => toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" });

/** One answered decision that reruns demo-post, then a carry-out cycle on `host`. */
async function cycle(host: "vercel" | "local", timeoutSec: number, opts: { callSec?: number; setupSec?: number } = {}) {
  let t = START;
  const clock = () => new Date(t);
  const { fake, client } = await agentQuiver({ now: clock });
  const id = await client.createDecision({ type: "yes_with_changes", question: "Edit?", idempotency_key: "rerun-1", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
  fake.answer(id, { note: "Shorter" }, new Date(START).toISOString());
  if (opts.setupSec) {
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => (tool === "get_skill" && (t += opts.setupSec! * 1000), call(tool, args))) as typeof client.call;
  }
  const adapter = new ScriptedAdapter([], () => ((t += (opts.callSec ?? 1) * 1000), slowCall()));
  const res = await runCarryoutCycle(makeConfig({ host }), {
    quiver: client,
    jobs: new Map([["demo-post-job", job(timeoutSec)]]),
    adapterFactory: factoryFor(adapter),
    sink: new MemorySink(),
    env: {},
    now: clock,
    sleep: async () => undefined,
    results: new Map(),
  });
  return { fake, adapter, res, id };
}

describe("a carry-out rerun on a host with a function limit", () => {
  it("is not started when it cannot finish by the limit less the reserve, and its decision stays answered", async () => {
    // 200 s of work and 90 s to record it is 290 s: inside Hobby's 300 s, but past 300 - 40.
    expect(HOST_RESERVE_SEC).toBe(40);
    const { fake, adapter, res, id } = await cycle("vercel", 200);
    expect(res.status).toBe("done");
    expect(adapter.requests).toHaveLength(0);
    expect(res.summary!.left).toEqual([id]);
    expect(fake.decisions.find((d) => d.id === id)!["status"]).toBe("answered");
    expect(fake.runs.some((r) => r.status === "running")).toBe(false);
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

  it("local keeps today's behavior: the same 200 s rerun starts", async () => {
    const { adapter, res } = await cycle("local", 200, { callSec: 1 });
    expect(res.status).toBe("done");
    expect(adapter.requests.length).toBeGreaterThan(0);
  });
});

describe("a job run inside carry-out", () => {
  it("counts the host's limit from the invocation's start, not from the job's own start", async () => {
    let t = START;
    const { fake, client } = await agentQuiver({ now: () => new Date(t) });
    const adapter = new ScriptedAdapter([], () => ((t += 100_000), slowCall()));
    const out = await runJob(
      { job: job(300) },
      // The invocation started 200 s ago: 60 s of the 260 remain, so one 100 s call is the last.
      { config: makeConfig({ host: "vercel" }), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: () => new Date(t), env: {}, invocationStartedAt: START - 200_000 },
    );
    expect(adapter.requests).toHaveLength(1);
    expect(out.status).toBe("failed");
    expect(fake.runs.at(-1)!.status).toBe("failed");
  });
});
