// Review follow-ups for run reporting: the retry state machine, retries dispatched to their own
// invocation on Vercel, the carry-out interval, shared jobs past one page, failure decision
// generations, idempotency keys in the fake, log files before the run id, partial reports,
// spend-cap retries and step labels.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runCarryout, retrySource, type CarryoutDeps } from "../src/carryout/index.ts";
import { formatSpendByJob, spendByJob } from "../src/commands/spend.ts";
import { checkCarryoutInterval } from "../src/commands/doctor-host.ts";
import { QuiverUnreachableError } from "../src/errors.ts";
import { defineJob } from "../src/job.ts";
import { raiseFailureDecision } from "../src/runner/failure.ts";
import { failedFinding, runJob } from "../src/runner/index.ts";
import { RunLedger } from "../src/runner/produced.ts";
import { carryoutTimeoutSec, retryReplay, runCarryoutCycle, vercelDispatch } from "../src/runtime.ts";
import { carryoutEveryMinutes } from "../src/carryout/interval.ts";
import { scheduledEntries } from "../src/hosts/plan.ts";
import { startTelemetry } from "../src/telemetry/index.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { createRedactor } from "../src/gateway/redact.ts";
import { agentQuiver, fakeQuiver, finish, makeConfig as baseConfig, ScriptedAdapter, text, factoryFor } from "./helpers.ts";
import type { Decision } from "../src/quiver/client.ts";
import type { Check } from "../src/commands/doctor.ts";

const LOGS = mkdtempSync(join(tmpdir(), "artemis-review-"));
const makeConfig: typeof baseConfig = (overrides = {}) => baseConfig({ logs: { dir: LOGS }, ...overrides });
afterAll(() => rmSync(LOGS, { recursive: true, force: true }));

const postJob = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 60, hosted: true });
const otherJob = defineJob({ ...postJob, name: "demo-post-other" });
const jobs = new Map([
  ["demo-post-job", postJob],
  ["demo-post-other", otherJob],
]);
const cutJudge = () => text('{"dimensions":[{"name":"Specificity","score":0,"reason":"x');
const failing = () => new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge()]);

const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const MIN = 60_000;

/** A fake Quiver on a clock the test moves. */
async function world() {
  let t = T0;
  const clock = () => new Date(t);
  const q = await agentQuiver({ now: clock });
  return { ...q, clock, at: (ms: number) => (t = T0 + ms) };
}

/** Both jobs fail the same way at 10:00; the decision is answered "Retry now" at 10:05. */
async function sharedRetry() {
  const w = await world();
  const deps = { config: makeConfig(), quiver: w.client, sink: new MemorySink(), env: {}, now: w.clock };
  const first = await runJob({ job: postJob }, { ...deps, adapterFactory: factoryFor(failing()) });
  await runJob({ job: otherJob }, { ...deps, adapterFactory: factoryFor(failing()) });
  const id = first.decisionIds[0]!;
  w.at(5 * MIN);
  w.fake.answer(id, { choice: "pick", text: "retry-now" });
  return { ...w, id };
}

type W = Awaited<ReturnType<typeof world>>;
const decisionOf = (w: W, id: string) => w.fake.decisions.find((d) => d.id === id)!;
const comments = (w: W, id: string) => ((decisionOf(w, id)["comments"] as { body: string }[] | undefined) ?? []).map((c) => c.body);

function cycle(w: W, over: Partial<CarryoutDeps> = {}) {
  return runCarryout({ quiver: w.client, outbound: {} as never, rerunSkill: async () => ({}), sleep: async () => undefined, now: w.clock, jobMs: () => 60_000, ...over });
}

/** A runJob that opens and closes a real run in the fake, like the runtime's. */
function realRun(w: W, ran: string[], status: "done" | "failed" = "done") {
  return async (job: string) => {
    ran.push(job);
    const s = await w.client.runStarted(job, 60, true);
    if (s.status === "refused") return { status: "refused" as const, reason: s.reason };
    await w.client.runFinished({ runId: s.runId, status, costUsd: 0, summary: {} as never, decisionsCreated: 0 });
    return { status };
  };
}

describe("retry state machine", () => {
  it("a lock refusal is not marked seen: the decision stays answered and the job runs next cycle", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const one = await cycle(w, { runJob: async () => ({ status: "refused", reason: "locked" }) });
    expect(one.left).toEqual([w.id]);
    expect(decisionOf(w, w.id).status).toBe("answered");
    w.at(40 * MIN);
    const ran: string[] = [];
    const two = await cycle(w, { runJob: realRun(w, ran) });
    expect(ran.sort()).toEqual(["demo-post-job", "demo-post-other"]);
    expect(two.done).toEqual([w.id]);
  });

  it("a paused job is a final answer: marked, and the decision closes saying so", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const res = await cycle(w, { runJob: async (job) => (job === "demo-post-job" ? { status: "refused", reason: "paused" } : { status: "done" }) });
    expect(res.done).toEqual([w.id]);
    expect(String(decisionOf(w, w.id)["note"])).toContain("demo-post-job was not retried (paused)");
  });

  it("killed mid-retry: the next cycle finds the run it started and does not run the job again", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const ran: string[] = [];
    // The first retry opens its run, then the process dies.
    await expect(
      cycle(w, {
        runJob: async (job) => {
          ran.push(job);
          await w.client.runStarted(job, 60, true);
          throw new QuiverUnreachableError("process killed");
        },
      }),
    ).rejects.toThrow(/killed/);
    w.at(40 * MIN);
    const res = await cycle(w, { runJob: realRun(w, ran) });
    expect(ran).toEqual(["demo-post-job", "demo-post-other"]);
    expect(res.done).toEqual([w.id]);
    expect(String(decisionOf(w, w.id)["note"])).toMatch(/demo-post-job started in an earlier cycle \(run \S+, running\)/);
  });

  it("killed after the run, before its mark: the next cycle records it instead of rerunning", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const ran: string[] = [];
    const finished = realRun(w, ran);
    await expect(
      cycle(w, {
        runJob: async (job) => {
          await finished(job);
          throw new QuiverUnreachableError("process killed");
        },
      }),
    ).rejects.toThrow(/killed/);
    w.at(40 * MIN);
    await cycle(w, { runJob: realRun(w, ran) });
    expect(ran).toEqual(["demo-post-job", "demo-post-other"]);
    expect(String(decisionOf(w, w.id)["note"])).toMatch(/demo-post-job started in an earlier cycle \(run \S+, done\)/);
  });

  it("a done mark that can't be written never fails the decision or raises another", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const before = w.fake.decisions.length;
    // started marks are written; done marks fail.
    const real = w.client.markSeen.bind(w.client);
    const mark = vi.spyOn(w.client, "markSeen").mockImplementation(async (source, keys) => (keys.some((k) => k.startsWith("done:")) ? Promise.reject(new Error("mark_seen down")) : real(source, keys)));
    const sink = new MemorySink();
    const log = new RunLog({ job: "carryout", runId: "r", sink, redact: createRedactor([]) });
    const res = await cycle(w, { runJob: realRun(w, []), log });
    expect(mark).toHaveBeenCalled();
    expect(res.done).toEqual([w.id]);
    expect(res.failed).toEqual([]);
    expect(w.fake.decisions).toHaveLength(before);
    expect(sink.records().some((r) => r["event"] === "carryout.retry_mark_failed")).toBe(true);
  });
});

describe("retries on Vercel run in their own invocation", () => {
  const SECRET = "c".repeat(64);
  const env = { VERCEL_PROJECT_PRODUCTION_URL: "agent.example.com", CRON_SECRET: SECRET };

  it("carry-out calls the job's cron URL with force and the decision, and confirms only the 202", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const fetch = vi.fn(async () => new Response(JSON.stringify({ status: "accepted" }), { status: 202 }));
    const res = await runCarryoutCycle(makeConfig({ host: "vercel" }), { quiver: w.client, jobs, sink: new MemorySink(), env, now: w.clock, sleep: async () => undefined, fetch });
    // A 202 is not a run: the decision waits for the next cycle to find one.
    expect(res.summary!.left).toEqual([w.id]);
    const urls = fetch.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(urls).toEqual([`https://agent.example.com/api/cron/demo-post-job?force=1&retry=${w.id}`, `https://agent.example.com/api/cron/demo-post-other?force=1&retry=${w.id}`]);
    const init = (fetch.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    // Nothing ran inside carry-out.
    expect(w.fake.runs.filter((r) => r.job.startsWith("demo-post") && r.status === "done")).toHaveLength(0);
    // The handler's invocations run the jobs; the next cycle finds both runs and closes the decision.
    await realRun(w, [])("demo-post-job");
    await realRun(w, [])("demo-post-other");
    w.at(40 * MIN);
    const next = await runCarryoutCycle(makeConfig({ host: "vercel" }), { quiver: w.client, jobs, sink: new MemorySink(), env, now: w.clock, sleep: async () => undefined, fetch });
    expect(next.summary!.done).toEqual([w.id]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(decisionOf(w, w.id)["note"])).toMatch(/^Retried: demo-post-job started in an earlier cycle \(run \S+, done\); demo-post-other started in an earlier cycle \(run \S+, done\)\.$/);
  });

  it("a dispatch that fails leaves the decision answered with one by-hand comment", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const fetch = vi.fn(async () => new Response("nope", { status: 500 }));
    const run = () => runCarryoutCycle(makeConfig({ host: "vercel" }), { quiver: w.client, jobs, sink: new MemorySink(), env, now: w.clock, sleep: async () => undefined, fetch });
    const one = await run();
    expect(one.summary!.left).toEqual([w.id]);
    w.at(40 * MIN);
    await run();
    expect(decisionOf(w, w.id).status).toBe("answered");
    const byHand = comments(w, w.id).filter((c) => c.includes("Run it by hand"));
    expect(byHand).toEqual([
      "Carry-out couldn't start demo-post-job in its own run (HTTP 500). Run it by hand: npm run run -- demo-post-job --force (or call the job's cron URL with ?force=1).",
      "Carry-out couldn't start demo-post-other in its own run (HTTP 500). Run it by hand: npm run run -- demo-post-other --force (or call the job's cron URL with ?force=1).",
    ]);
  });

  it("without a production URL there is no dispatch; config vercel.url is used when set", () => {
    expect(vercelDispatch(makeConfig({ host: "vercel" }), { CRON_SECRET: SECRET }, vi.fn())).toBeUndefined();
    expect(vercelDispatch(makeConfig({ host: "local" }), env, vi.fn())).toBeUndefined();
    expect(vercelDispatch(makeConfig({ host: "vercel", vercel: { url: "https://custom.example.com/" } }), { CRON_SECRET: SECRET }, vi.fn())).toBeTypeOf("function");
  });

  it("the cron handler loads the replay from the decision, not the URL", async () => {
    const w = await world();
    const event = { repo: "acme/app", sha: "abc123", kind: "merge" };
    const id = await w.client.createDecision({ type: "pick_one", question: "q", options: ["Retry now", "Dismiss"], idempotency_key: "rf", created_by: "artemis:demo-post", action: { skill: "artemis:run-failure", params: { job: "change-pipeline", inputs: { event }, audience: "platform-engineers" } } });
    expect(await retryReplay(id, "change-pipeline", { quiver: w.client })).toEqual({ inputs: { event }, audience: "platform-engineers" });
    expect(await retryReplay(id, "other-job", { quiver: w.client })).toEqual({});
    const plain = await w.client.createDecision({ type: "yes_no", question: "q2", idempotency_key: "p", created_by: "artemis:x" });
    await expect(retryReplay(plain, "change-pipeline", { quiver: w.client })).rejects.toThrow(/not a run-failure decision/);
  });
});

describe("carry-out interval", () => {
  it("rejects intervals under 11 minutes, and every allowed one frees the lock before the next cycle", () => {
    expect(makeConfig({ carryout: { everyMinutes: 10 } }).carryout.everyMinutes).toBe(11);
    for (const host of ["local", "vercel", "netlify", "railway"] as const) {
      for (const plan of ["hobby", "pro"] as const) {
        for (const every of [11, 12, 13, 15, 20, 25, 30, 50, 60, 90, 1440]) {
          const config = makeConfig({ host, vercel: { plan }, carryout: { everyMinutes: every } });
          // The installed schedule fires at even gaps of this many minutes (no short gap at the top of the hour).
          const gap = carryoutEveryMinutes(config);
          expect(gap).toBeGreaterThanOrEqual(every);
          expect(60 % gap === 0 || (gap % 60 === 0 && 1440 % gap === 0)).toBe(true);
          if (host !== "vercel") expect(scheduledEntries(config, []).at(-1)!.schedule).toMatchObject({ kind: "interval", minutes: gap });
          expect(carryoutTimeoutSec(config) + 300).toBeLessThan(gap * 60);
        }
      }
    }
  });

  it("doctor says how long the lock is against the interval", () => {
    const checks: Check[] = [];
    checkCarryoutInterval((service, name, level, detail) => checks.push({ service, name, level, detail } as Check), makeConfig({ carryout: { everyMinutes: 11 } }));
    expect(checks).toEqual([expect.objectContaining({ name: "carry-out interval", level: "ok", detail: "every 12 min (carryout.everyMinutes 11, rounded up to an even cron interval): a cycle runs up to 360 s and its lock (660 s) ends 60 s before the next" })]);
  });
});

describe("shared jobs", () => {
  it("a list_runs error leaves Retry and Pause answered instead of acting on one job", async () => {
    const retry = await sharedRetry();
    vi.spyOn(retry.client, "listRuns").mockRejectedValue(new Error("list_runs down"));
    const ran: string[] = [];
    const one = await cycle(retry, { runJob: realRun(retry, ran) });
    expect(one.left).toEqual([retry.id]);
    expect(ran).toEqual([]);
    expect(decisionOf(retry, retry.id).status).toBe("answered");

    const pause = await sharedRetry();
    pause.fake.answer(pause.id, { choice: "pick", text: "pause-this-job" });
    vi.spyOn(pause.client, "listRuns").mockRejectedValue(new Error("list_runs down"));
    const two = await cycle(pause);
    expect(two.left).toEqual([pause.id]);
    expect(pause.fake.paused.size).toBe(0);
  });

  it("finds a linked job behind more than 100 newer failed runs", async () => {
    const w = await sharedRetry();
    for (let i = 0; i < 150; i += 1) {
      const s = await w.client.runStarted(`noise-${i}`, 60, true);
      if (s.status === "started") await w.client.runFinished({ runId: s.runId, status: "failed", costUsd: 0, summary: {} as never, decisionsCreated: 0, failedStep: "agent", error: "x" });
    }
    w.at(10 * MIN);
    const ran: string[] = [];
    await cycle(w, { runJob: realRun(w, ran) });
    expect(ran.sort()).toEqual(["demo-post-job", "demo-post-other"]);
  });
});

describe("failure decision generations", () => {
  const job = postJob;
  const log = () => new RunLog({ job: job.name, runId: "r", sink: new MemorySink(), redact: createRedactor([]) });

  it("asks get_decision when create_decision gives no status, and moves on from an answered one", async () => {
    const w = await world();
    const existing = await w.client.createDecision({ type: "yes_no", question: "old", idempotency_key: "old", created_by: "artemis:x" });
    w.fake.answer(existing, { choice: "yes" });
    const raise = vi.spyOn(w.client, "raiseDecision");
    raise.mockResolvedValueOnce({ id: existing, created: false, status: null });
    const id = await raiseFailureDecision({ quiver: w.client, log: log(), job, runId: "run_1", stepName: "score", err: new Error("x"), error: "x", now: w.clock() });
    expect(id).not.toBe(existing);
    expect(String(raise.mock.calls[1]![0].idempotency_key)).toMatch(/:2$/);
    expect(comments(w, existing)).toEqual([]);
  });

  it("past the last generation it warns and raises a decision under its own key, never a closed one", async () => {
    const w = await world();
    const sink = new MemorySink();
    const closed = await w.client.createDecision({ type: "yes_no", question: "old", idempotency_key: "c", created_by: "artemis:x" });
    w.fake.answer(closed, { choice: "yes" });
    const raise = vi.spyOn(w.client, "raiseDecision");
    for (let i = 0; i < 5; i += 1) raise.mockResolvedValueOnce({ id: closed, created: false, status: "done" });
    const id = await raiseFailureDecision({ quiver: w.client, log: new RunLog({ job: job.name, runId: "r", sink, redact: createRedactor([]) }), job, runId: "run#7/x", stepName: "score", err: new Error("x"), error: "x", now: w.clock() });
    expect(id).not.toBe(closed);
    const key = String(raise.mock.calls[5]![0].idempotency_key);
    expect(key).toMatch(/^run-failure:[0-9a-f]+:2026-11-27:overflow:run-run-7-x$/);
    expect(sink.records().some((r) => r["event"] === "failure.generations_exhausted" && r["level"] === "warn")).toBe(true);
  });

  it("a run id in the per-run key is made safe", async () => {
    const w = await world();
    const raise = vi.spyOn(w.client, "raiseDecision");
    await raiseFailureDecision({ quiver: w.client, log: log(), job, runId: "run#1/a b", stepName: "score", err: new Error("x"), error: "x", now: w.clock(), replay: { audience: "devs" } });
    expect(String(raise.mock.calls[0]![0].idempotency_key)).toMatch(/:run-run-1-a-b$/);
  });
});

describe("fake Quiver idempotency keys", () => {
  it("refuses keys Quiver reserves, and over-long ones", async () => {
    const w = await world();
    const make = (key: string) => w.client.createDecision({ type: "yes_no", question: `q ${key.slice(0, 10)}`, idempotency_key: key, created_by: "artemis:x" });
    await expect(make("auto:x")).rejects.toThrow(/reserved/);
    await expect(make("Score:x")).rejects.toThrow(/reserved/);
    await expect(make("a#b")).rejects.toThrow(/reserved/);
    await expect(make("k".repeat(201))).rejects.toThrow(/200/);
    await expect(make("run-failure:abc:2026-11-27")).resolves.toBeTruthy();
  });
});

describe("run log before the run id", () => {
  it("writes local-*.jsonl at once, then moves it into the run's file", () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-tel-"));
    try {
      const config = makeConfig({ host: "local", logs: { dir } });
      const tel = startTelemetry({ config, job: "weekly-report", runId: "local-1", redact: createRedactor([]), env: {} });
      tel.log.event("before.id");
      // A crash here loses nothing: the line is already on disk.
      expect(readFileSync(join(dir, "weekly-report", "local-1.jsonl"), "utf8")).toContain("before.id");
      tel.setRunId("run_9");
      tel.log.event("after.id");
      expect(readdirSync(join(dir, "weekly-report"))).toEqual(["run_9.jsonl"]);
      const lines = readFileSync(join(dir, "weekly-report", "run_9.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.map((l) => [l["event"], l["run_id"]])).toEqual([
        ["before.id", "run_9"],
        ["after.id", "run_9"],
      ]);
      expect(existsSync(join(dir, "weekly-report", "local-1.jsonl"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("report", () => {
  it("says a period is partial when list_runs is cut off inside it", async () => {
    const w = await world();
    for (let i = 0; i < 200; i += 1) {
      const s = await w.client.runStarted(`job-${i % 3}`, 60, true);
      if (s.status === "started") await w.client.runFinished({ runId: s.runId, status: "done", costUsd: 0.01, summary: {} as never, decisionsCreated: 0 });
    }
    const out = formatSpendByJob(await spendByJob(w.client, { now: w.clock() })).join("\n");
    expect(out).toMatch(/Today: \$\d+\.\d\d \(partial: only the latest 200 runs were listed\)/);
  });
});

describe("a retry that hits the day spend cap", () => {
  it("stays answered with one comment, and runs again the next day", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    const ran: string[] = [];
    const capped = async (job: string) => (ran.push(job), { status: "failed" as const, reason: "day spend cap", spendCap: true });
    const one = await cycle(w, { runJob: capped });
    expect(one.left).toEqual([w.id]);
    w.at(40 * MIN);
    await cycle(w, { runJob: capped });
    expect(ran).toEqual(["demo-post-job"]);
    expect(comments(w, w.id).filter((c) => c.includes("spend cap"))).toEqual(["demo-post-job hit today's spend cap; will retry tomorrow."]);
    expect(decisionOf(w, w.id).status).toBe("answered");
    w.at(24 * 60 * MIN);
    const res = await cycle(w, { runJob: realRun(w, ran) });
    expect(ran).toEqual(["demo-post-job", "demo-post-job", "demo-post-other"]);
    expect(res.done).toEqual([w.id]);
  });

  it("the runtime reports a retry stopped by the spend cap as such", async () => {
    const w = await sharedRetry();
    w.at(10 * MIN);
    w.fake.daySpend = 20;
    const res = await runCarryoutCycle(makeConfig(), { quiver: w.client, jobs, sink: new MemorySink(), env: {}, now: w.clock, sleep: async () => undefined, adapterFactory: factoryFor(new ScriptedAdapter([])) });
    expect(res.summary!.left).toEqual([w.id]);
    expect(comments(w, w.id)).toContain("demo-post-job hit today's spend cap; will retry tomorrow.");
  });
});

describe("step labels", () => {
  it("names the step the same way in the headline, the line and the notes", () => {
    const ledger = new RunLedger();
    ledger.add({ kind: "artifact", id: "art_1", title: "Post", draft: true } as never);
    const f = failedFinding({ ledger, stepName: "score", error: "boom", decisionId: null, costUsd: 0, usage: [] });
    expect(f.headline).toBe("1 saved, then failed at the scoring step");
    expect(f.line).toBe("Failed at the scoring step: boom.");
    expect(f.noted.map((n) => n.metric)).toContain('Saved "Post", then the run failed at the scoring step. Check it in Quiver before you use it.');
  });
});

describe("retry source", () => {
  it("is a run-state slug", () => {
    expect(retrySource("dec_ABC#1")).toBe("retry:decision-dec_abc-1");
  });
});

// Decision type kept in use for the helpers above.
export type _D = Decision;
