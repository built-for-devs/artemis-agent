// Second review of the retry follow-ups: dispatched retries are confirmed by their run, a
// spend-capped run never counts as the retry, timeouts and missing marks never close or comment
// wrongly, short intervals are clamped, and vercel.url is an https origin. Every run here is a
// real fake-Quiver run.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runCarryout, type CarryoutDeps } from "../src/carryout/index.ts";
import { checkCarryoutInterval } from "../src/commands/doctor-host.ts";
import type { Check } from "../src/commands/doctor.ts";
import { defineJob } from "../src/job.ts";
import { runJob } from "../src/runner/index.ts";
import { runCarryoutCycle } from "../src/runtime.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { agentQuiver, factoryFor, finish, judge, makeConfig as baseConfig, ScriptedAdapter, text } from "./helpers.ts";

const LOGS = mkdtempSync(join(tmpdir(), "artemis-review2-"));
const makeConfig: typeof baseConfig = (overrides = {}) => baseConfig({ logs: { dir: LOGS }, ...overrides });
afterAll(() => rmSync(LOGS, { recursive: true, force: true }));

const postJob = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 60, hosted: true });
const otherJob = defineJob({ ...postJob, name: "demo-post-other" });
const jobs = new Map([
  ["demo-post-job", postJob],
  ["demo-post-other", otherJob],
]);
const failing = () => new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), text('{"dimensions":[{"name":"Specificity","score":0,"reason":"x')]);
const ok = () => [finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")];

const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SECRET = "c".repeat(64);
const ENV = { VERCEL_PROJECT_PRODUCTION_URL: "agent.example.com", CRON_SECRET: SECRET };

async function sharedRetry() {
  let t = T0;
  const clock = () => new Date(t);
  const q = await agentQuiver({ now: clock });
  const deps = { config: makeConfig(), quiver: q.client, sink: new MemorySink(), env: {}, now: clock };
  const first = await runJob({ job: postJob }, { ...deps, adapterFactory: factoryFor(failing()) });
  await runJob({ job: otherJob }, { ...deps, adapterFactory: factoryFor(failing()) });
  const id = first.decisionIds[0]!;
  t = T0 + 5 * MIN;
  q.fake.answer(id, { choice: "pick", text: "retry-now" });
  return { ...q, clock, id, at: (ms: number) => (t = T0 + ms) };
}
type W = Awaited<ReturnType<typeof sharedRetry>>;
const decisionOf = (w: W) => w.fake.decisions.find((d) => d.id === w.id)!;
const comments = (w: W) => ((decisionOf(w)["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);
const runsOf = (w: W, job: string) => w.fake.runs.filter((r) => r.job === job && Date.parse(r.started_at) > T0 + 5 * MIN);

/** A real run in the fake, as the cron handler's invocation makes it. */
async function realRun(w: W, job: string, status: "done" | "failed" = "done", error?: string): Promise<void> {
  const s = await w.client.runStarted(job, 60, true);
  if (s.status === "started") await w.client.runFinished({ runId: s.runId, status, costUsd: 0, summary: {} as never, decisionsCreated: 0, ...(error ? { error, failedStep: "start" } : {}) });
}

const vercelCycle = (w: W, fetch: (url: string) => Promise<Response>) =>
  runCarryoutCycle(makeConfig({ host: "vercel" }), { quiver: w.client, jobs, sink: new MemorySink(), env: ENV, now: w.clock, sleep: async () => undefined, fetch: vi.fn(fetch) });
const jobIn = (url: string) => /\/api\/cron\/([^?]+)/.exec(url)![1]!;

describe("dispatched retries are confirmed by their run", () => {
  it("a 202 alone never closes the decision; a run refused after it is retried, and a final refusal is recorded", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    // The handler answered 202, then the job was refused (another run held the lock): no run.
    const one = await vercelCycle(w, async () => new Response("{}", { status: 202 }));
    expect(one.summary!.left).toEqual([w.id]);
    expect(decisionOf(w).status).toBe("answered");
    // Next cycle: no run since the answer, so it dispatches again. One job runs; the other is paused.
    w.fake.paused.set("demo-post-other", "paused by a person");
    w.at(40 * MIN);
    const two = await vercelCycle(w, async (url) => {
      const job = jobIn(url);
      if (w.fake.paused.has(job)) return Response.json({ status: "refused", reason: "paused" }, { status: 409 });
      await realRun(w, job);
      return new Response("{}", { status: 202 });
    });
    expect(two.summary!.left).toEqual([w.id]);
    // The cycle after finds the run and closes the decision.
    w.at(70 * MIN);
    const three = await vercelCycle(w, async () => new Response("{}", { status: 202 }));
    expect(three.summary!.done).toEqual([w.id]);
    const note = String(decisionOf(w)["note"]);
    expect(note).toMatch(/demo-post-job started in an earlier cycle \(run \S+, done\)/);
    expect(note).toContain("demo-post-other had its attempt in an earlier cycle");
    expect(comments(w)).toContain("demo-post-other was not retried (paused).");
    expect(runsOf(w, "demo-post-job")).toHaveLength(1);
    expect(runsOf(w, "demo-post-other")).toHaveLength(0);
  });

  it("a dispatch that times out is checked next cycle, with no by-hand comment", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    // The handler ran the jobs, but carry-out's call timed out before the answer.
    const one = await vercelCycle(w, async (url) => {
      await realRun(w, jobIn(url));
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(one.summary!.left).toEqual([w.id]);
    expect(comments(w).filter((c) => c.includes("by hand"))).toEqual([]);
    w.at(40 * MIN);
    const fetch = vi.fn(async () => new Response("{}", { status: 202 }));
    const two = await vercelCycle(w, fetch);
    expect(fetch).not.toHaveBeenCalled();
    expect(two.summary!.done).toEqual([w.id]);
  });

  it("a handler without waitUntil (503) makes carry-out run the job itself", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const adapter = new ScriptedAdapter([...ok(), ...ok()]);
    const res = await runCarryoutCycle(makeConfig({ host: "vercel" }), {
      quiver: w.client,
      jobs,
      adapterFactory: factoryFor(adapter),
      sink: new MemorySink(),
      env: ENV,
      now: w.clock,
      sleep: async () => undefined,
      fetch: vi.fn(async () => Response.json({ error: "retry: no waitUntil" }, { status: 503 })),
    });
    expect(res.summary!.done).toEqual([w.id]);
    expect(runsOf(w, "demo-post-job").map((r) => r.status)).toEqual(["done"]);
  });
});

describe("a spend-capped retry", () => {
  it("runs again the next day: the capped run is not the retry", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    w.fake.daySpend = 20;
    const day1 = await runCarryoutCycle(makeConfig(), { quiver: w.client, jobs, adapterFactory: factoryFor(new ScriptedAdapter([])), sink: new MemorySink(), env: {}, now: w.clock, sleep: async () => undefined });
    expect(day1.summary!.left).toEqual([w.id]);
    expect(runsOf(w, "demo-post-job").map((r) => r.status)).toEqual(["failed"]);
    expect(comments(w)).toContain("demo-post-job hit today's spend cap; will retry tomorrow.");
    w.at(DAY + 10 * MIN);
    w.fake.daySpend = 0;
    const adapter = new ScriptedAdapter([...ok(), ...ok()]);
    const day2 = await runCarryoutCycle(makeConfig(), { quiver: w.client, jobs, adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {}, now: w.clock, sleep: async () => undefined });
    expect(day2.summary!.done).toEqual([w.id]);
    expect(runsOf(w, "demo-post-job").map((r) => r.status)).toEqual(["failed", "done"]);
    expect(String(decisionOf(w)["note"])).toMatch(/^Retried: demo-post-job ran again and finished; demo-post-other ran again and finished\. Carried out 24h after/);
  });

  it("a dispatched retry stopped by the cap after its 202 is commented on and retried the next day", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    await vercelCycle(w, async (url) => {
      await realRun(w, jobIn(url), "failed", "spend cap reached: day cap $20.00, spent $20.0000");
      return new Response("{}", { status: 202 });
    });
    w.at(40 * MIN);
    const later = await vercelCycle(w, async () => new Response("{}", { status: 202 }));
    expect(later.summary!.left).toEqual([w.id]);
    expect(comments(w)).toContain("demo-post-job hit today's spend cap; will retry tomorrow.");
    w.at(DAY + 10 * MIN);
    await vercelCycle(w, async (url) => (await realRun(w, jobIn(url)), new Response("{}", { status: 202 })));
    w.at(DAY + 40 * MIN);
    const done = await vercelCycle(w, async () => new Response("{}", { status: 202 }));
    expect(done.summary!.done).toEqual([w.id]);
    expect(runsOf(w, "demo-post-job").map((r) => r.status)).toEqual(["failed", "done"]);
  });
});

describe("retry marks and refusals", () => {
  const cycle = (w: W, over: Partial<CarryoutDeps>) => runCarryout({ quiver: w.client, outbound: {} as never, rerunSkill: async () => ({}), sleep: async () => undefined, now: w.clock, jobMs: () => 60_000, ...over });

  it("a started mark that can't be written runs nothing and leaves the decision", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    vi.spyOn(w.client, "markSeen").mockRejectedValue(new Error("mark_seen down"));
    const ran: string[] = [];
    const res = await cycle(w, { runJob: async (job) => (ran.push(job), await realRun(w, job), { status: "done" }) });
    expect(ran).toEqual([]);
    expect(res.left).toEqual([w.id]);
    expect(res.failed).toEqual([]);
  });

  it("only the exact 'locked' reason waits; any other refusal is final", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const res = await cycle(w, { runJob: async () => ({ status: "refused", reason: "blocked by policy" }) });
    expect(res.done).toEqual([w.id]);
    expect(String(decisionOf(w)["note"])).toContain("demo-post-job was not retried (blocked by policy)");
  });

  it("a decision with no timestamps still finds a recent run instead of comparing with NaN", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    // Killed after the run, before its mark.
    await expect(
      cycle(w, {
        runJob: async (job) => {
          await realRun(w, job);
          throw Object.assign(new (await import("../src/errors.ts")).QuiverUnreachableError("killed"));
        },
      }),
    ).rejects.toThrow(/killed/);
    const d = decisionOf(w);
    delete d["answered_at"];
    delete d["created_at"];
    w.at(40 * MIN);
    const ran: string[] = [];
    await cycle(w, { runJob: async (job) => (ran.push(job), await realRun(w, job), { status: "done" }) });
    expect(ran).toEqual(["demo-post-other"]);
  });
});

describe("carry-out interval clamp", () => {
  it("clamps intervals under 11 to 11 with one warning, and doctor warns", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const config = makeConfig({ carryout: { everyMinutes: 5 } });
      makeConfig({ carryout: { everyMinutes: 5 } });
      expect(config.carryout.everyMinutes).toBe(11);
      const warnings = write.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("carryout.everyMinutes"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/carryout.everyMinutes 5 is below 11; using 11/);
      const checks: Check[] = [];
      checkCarryoutInterval((service, name, level, detail) => checks.push({ service, name, level, detail } as Check), config);
      expect(checks[0]).toMatchObject({ name: "carry-out interval", level: "warn", detail: expect.stringMatching(/carryout.everyMinutes is 5.*using 11/) });
    } finally {
      write.mockRestore();
    }
  });
});

describe("vercel.url", () => {
  it("must be an https origin", () => {
    expect(() => makeConfig({ vercel: { url: "http://agent.example.com" } })).toThrow(/vercel.url/);
    expect(() => makeConfig({ vercel: { url: "https://agent.example.com/api" } })).toThrow(/vercel.url/);
    expect(() => makeConfig({ vercel: { url: "https://agent.example.com/?x=1" } })).toThrow(/vercel.url/);
    expect(makeConfig({ vercel: { url: "https://agent.example.com/" } }).vercel.url).toBe("https://agent.example.com");
  });
});

describe("retry comments need an agent key", () => {
  it("a person's key never comments (Quiver would take it as their answer); a retry that can never fit still closes", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    vi.spyOn(w.client, "isAgentKey").mockResolvedValue(false);
    const comment = vi.spyOn(w.client, "commentDecision");
    const big = new Map([...jobs].map(([k, j]) => [k, { ...j, timeoutSec: 5000 }]));
    const res = await runCarryoutCycle(makeConfig({ host: "vercel" }), { quiver: w.client, jobs: big, sink: new MemorySink(), env: {}, now: w.clock, sleep: async () => undefined });
    expect(comment).not.toHaveBeenCalled();
    expect(res.summary!.done).toEqual([w.id]);
    expect(decisionOf(w).status).toBe("done");
    expect(String(decisionOf(w)["note"])).toMatch(/can't finish within the host's time limit/);
  });
});
