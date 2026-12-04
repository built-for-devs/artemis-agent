// Run records: usage (tokens and cost by model), what a failed run saved, failure decisions
// a person can act on, the carry-out host, one log file per run, and a missing audience.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runCarryout } from "../src/carryout/index.ts";
import { planFor } from "../src/carryout/route.ts";
import { buildReport, formatReport } from "../src/commands/report.ts";
import { formatTokens, periodStart, spendByJob, usageFromLocalLog } from "../src/commands/spend.ts";
import { Gateway } from "../src/gateway/index.ts";
import { costOf, priceFor } from "../src/gateway/prices.ts";
import { mergeUsage, parseUsage, summarizeUsage, usageCallsFromLog, MAX_USAGE_ENTRIES } from "../src/gateway/usage.ts";
import { createRedactor } from "../src/gateway/redact.ts";
import { defineJob } from "../src/job.ts";
import type { Decision } from "../src/quiver/client.ts";
import { failureFingerprint, failureKey, failureSummary, FAILURE_OPTIONS, RUN_FAILURE_SKILL, shortError } from "../src/runner/failure.ts";
import { runJob } from "../src/runner/index.ts";
import { RunLedger } from "../src/runner/produced.ts";
import { StepError } from "../src/runner/skill.ts";
import { carryoutTimeoutSec, runCarryoutCycle } from "../src/runtime.ts";
import { startTelemetry } from "../src/telemetry/index.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { RateLimitError, TimeoutError } from "../src/errors.ts";
import { agentQuiver, factoryFor, fakeQuiver, finish, fixedNow, judge, makeConfig as baseConfig, ScriptedAdapter, text, toolCall } from "./helpers.ts";

// This file's run logs go to its own directory. The shared runs-test directory is written by
// other test files running in parallel, and removing it here raced their writes.
const LOGS = mkdtempSync(join(tmpdir(), "artemis-run-reporting-"));
const makeConfig: typeof baseConfig = (overrides = {}) => baseConfig({ logs: { dir: LOGS }, ...overrides });
afterAll(() => rmSync(LOGS, { recursive: true, force: true }));

const postJob = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 60, hosted: true });
const otherJob = defineJob({ ...postJob, name: "demo-post-other" });
const jobs = new Map([
  ["demo-post-job", postJob],
  ["demo-post-other", otherJob],
]);

/** The judge's JSON cut off mid-object, as a token limit leaves it. */
const cutJudge = (tail: string) => text(`{"dimensions":[{"name":"Specificity","score":0,"reason":"${tail}`);

function deps(client: Awaited<ReturnType<typeof fakeQuiver>>["client"], adapter: ScriptedAdapter, sink = new MemorySink()) {
  return { config: makeConfig(), quiver: client, adapterFactory: factoryFor(adapter), sink, now: fixedNow(), env: {} };
}

describe("usage", () => {
  it("prices cached tokens in cost_usd the same way the gateway and spend caps do", async () => {
    const config = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456" }, spend: { perJobUsd: 50, perDayUsd: 50 } } });
    const calls = [
      { inputTokens: 20_000, outputTokens: 900, cacheWriteTokens: 30_000 },
      { inputTokens: 1_500, outputTokens: 700, cacheReadTokens: 30_000, cacheWriteTokens: 4_000 },
    ];
    const adapter = new ScriptedAdapter(calls.map((usage) => ({ ...text("x"), usage })));
    const gw = new Gateway({ config, adapterFactory: factoryFor(adapter) });
    for (const _ of calls) await gw.complete({ tier: "draft", system: "s", messages: [], cache: true });
    const price = priceFor(config.models.draft, config.models.prices);
    const expected = calls.reduce((sum, u) => sum + costOf(u, price), 0);
    const [entry] = gw.usage;
    expect(entry).toMatchObject({ calls: 2, input_tokens: 21_500, output_tokens: 1_600, cache_read_tokens: 30_000, cache_write_tokens: 34_000 });
    expect(entry!.cost_usd).toBe(Math.round(expected * 1e6) / 1e6);
    expect(entry!.cost_usd).toBe(Math.round(gw.costUsd * 1e6) / 1e6);
    // Cached tokens are billed: the cost is more than the uncached input and output alone.
    expect(entry!.cost_usd).toBeGreaterThan(costOf({ inputTokens: 21_500, outputTokens: 1_600 }, price));
  });

  it("sums calls by provider, model and tier, rounds cost to 6 decimals, and caps the list", () => {
    const usage = summarizeUsage([
      { provider: "anthropic", model: "claude-sonnet-5-5", tier: "draft", inputTokens: 100, outputTokens: 10, costUsd: 0.1234564 },
      { provider: "anthropic", model: "claude-sonnet-5-5", tier: "draft", inputTokens: 200, outputTokens: 20, costUsd: 0.2 },
      { provider: "anthropic", model: "claude-haiku-5-5", tier: "judge", inputTokens: 50, outputTokens: 2048, costUsd: 0.01, cacheReadTokens: 40 },
    ]);
    expect(usage).toEqual([
      { provider: "anthropic", model: "claude-sonnet-5-5", tier: "draft", calls: 2, input_tokens: 300, output_tokens: 30, cost_usd: 0.323456 },
      { provider: "anthropic", model: "claude-haiku-5-5", tier: "judge", calls: 1, input_tokens: 50, output_tokens: 2048, cost_usd: 0.01, cache_read_tokens: 40 },
    ]);
    const many = summarizeUsage(Array.from({ length: 30 }, (_, i) => ({ provider: "openai", model: `m${i}`, tier: "draft", inputTokens: 1, outputTokens: 1, costUsd: i })));
    expect(many).toHaveLength(MAX_USAGE_ENTRIES);
    expect(many[0]!.model).toBe("m29");
    expect(mergeUsage([usage, usage])[0]).toMatchObject({ calls: 4, input_tokens: 600, cost_usd: 0.646912 });
    expect(mergeUsage([usage, usage])[1]).toMatchObject({ cache_read_tokens: 80 });
    expect(parseUsage("nope")).toBeNull();
    expect(parseUsage([{ model: "m", calls: 1.4, input_tokens: -3 }, { nope: 1 }])).toEqual([{ provider: "unknown", model: "m", tier: "unknown", calls: 1, input_tokens: 0, output_tokens: 0, cost_usd: 0 }]);
    const log = [
      JSON.stringify({ event: "gateway.call", provider: "anthropic", model: "claude-sonnet-5-5", tier: "draft", inputTokens: 5, outputTokens: 6, costUsd: 0.5, cacheWriteTokens: 9 }),
      '{"event":"gateway.call", torn',
      JSON.stringify({ event: "span", name: "gateway.call" }),
    ].join("\n");
    expect(summarizeUsage(usageCallsFromLog(log))).toEqual([{ provider: "anthropic", model: "claude-sonnet-5-5", tier: "draft", calls: 1, input_tokens: 5, output_tokens: 6, cost_usd: 0.5, cache_write_tokens: 9 }]);
  });

  it("a run prints its usage and sends it with run_finished and in the finding", async () => {
    const { fake, client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.status).toBe("done");
    expect(out.usage.map((u) => u.tier).sort()).toEqual(["draft", "judge"]);
    const draft = out.usage.find((u) => u.tier === "draft")!;
    expect(draft).toMatchObject({ provider: "anthropic", input_tokens: 1000, output_tokens: 100 });
    expect(fake.runs[0]!.usage).toEqual(out.usage);
    expect(out.finding?.usage).toEqual(out.usage);
    expect(out.usage.reduce((s, u) => s + u.cost_usd, 0)).toBeCloseTo(out.costUsd, 6);
  });
});

describe("artemis report: spend by job with tokens", () => {
  it("reads tokens from each run's usage, falls back to local logs, and prints today, 7d and month", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-report-"));
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    await runJob({ job: postJob }, deps(client, adapter));
    // A run Quiver holds no usage for, with a local log on this machine.
    fake.runs.push({ id: "run_old", job: "weekly-report", status: "failed", started_at: "2026-11-27T09:00:00.000Z", lock_until: "2026-11-27T09:00:00.000Z", cost: 0.2 });
    mkdirSync(join(dir, "weekly-report"));
    writeFileSync(join(dir, "weekly-report", "run_old.jsonl"), JSON.stringify({ ts: "2026-11-27T09:00:01.000Z", event: "gateway.call", provider: "anthropic", model: "claude-haiku-5-5", tier: "judge", inputTokens: 10488, outputTokens: 2048, costUsd: 0.2 }) + "\n");
    // And one with no usage anywhere.
    fake.runs.push({ id: "run_gone", job: "os-health", status: "done", started_at: "2026-11-27T08:00:00.000Z", lock_until: "2026-11-27T08:00:00.000Z", cost: 0.1 });

    const periods = await spendByJob(client, { logsDir: dir, now: fixedNow()() });
    expect(periods.map((p) => p.period)).toEqual(["today", "7d", "month"]);
    const today = periods[0]!;
    expect(today.jobs.find((j) => j.job === "demo-post-job")!.tokens).toMatchObject({ input: 3000, output: 500 });
    expect(today.jobs.find((j) => j.job === "weekly-report")!.tokens).toMatchObject({ input: 10488, output: 2048 });
    expect(today.jobs.find((j) => j.job === "os-health")).toMatchObject({ tokens: null, runsWithoutUsage: 1 });

    const report = await buildReport(client, { logsDir: dir, now: fixedNow()() });
    const printed = formatReport(report);
    expect(printed).toContain("Spend by job:");
    expect(printed).toContain("Last 7 days");
    expect(printed).toMatch(/weekly-report\s+1 run\s+\$\s+0\.20\s+10,488 in \/ 2,048 out/);
    expect(printed).toContain("tokens unknown");

    // list_runs unavailable: tokens come from every local log in the window.
    fake.failures.set("list_runs", "boom");
    const local = await spendByJob(client, { logsDir: dir, now: fixedNow()() });
    expect(local[0]!.jobs.find((j) => j.job === "weekly-report")!.tokens).toMatchObject({ input: 10488 });
  });

  it("formats cache tokens, and matches Quiver's period windows", () => {
    expect(formatTokens({ input: 1000, output: 20, cacheRead: 500, cacheWrite: 0 })).toBe("1,000 in / 20 out (500 cache read)");
    expect(formatTokens(null)).toBe("tokens unknown");
    const now = new Date("2026-12-04T16:30:00Z");
    expect(periodStart("today", now).toISOString()).toBe("2026-12-04T00:00:00.000Z");
    expect(periodStart("7d", now).toISOString()).toBe("2026-11-28T00:00:00.000Z");
    expect(periodStart("30d", now).toISOString()).toBe("2026-11-05T00:00:00.000Z");
    expect(periodStart("month", now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(usageFromLocalLog(undefined, "j", "r")).toBeNull();
    expect(usageFromLocalLog("/tmp", "../x", "r")).toBeNull();
  });
});

describe("a run that fails after saving", () => {
  it("reports the draft it saved, notes it, and raises a pick_one with a plain summary", async () => {
    const { fake, client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([
      toolCall("save_artifact", { type: "social_content", title: "Social week: icp 2026-12-07", content: "Draft" }),
      finish({ output: "Relaywire delivered 99.99% of events." }),
      cutJudge("The post never names a number and the close"),
    ]);
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.status).toBe("failed");
    const saved = fake.ws.artifacts.find((a) => a["title"] === "Social week: icp 2026-12-07")!;
    expect(saved).toBeTruthy();
    expect(saved["status"]).toBe("draft"); // the runner never moves it
    const finding = out.finding!;
    expect(finding.headline).toBe("1 saved, then failed at the scoring step");
    expect(finding.produced).toMatchObject([{ kind: "artifact", id: saved["id"] }, { kind: "decision", id: out.decisionIds[0] }]);
    expect(finding.noted).toEqual([{ kind: "note", metric: 'Saved "Social week: icp 2026-12-07", then the run failed at the scoring step. Check it in Quiver before you use it.', value: null, delta: null }]);
    expect(finding.line).not.toContain("{");
    expect(finding.usage?.length).toBeGreaterThan(0);

    const d = fake.decisions[0]!;
    expect(d).toMatchObject({
      type: "pick_one",
      question: "demo-post-job failed at the scoring step. What should the agent do?",
      summary: "The scoring step failed. This looks like a bug in the agent, not your setup.",
      reason: "unterminated JSON in model output (model output left out)",
      action: { skill: RUN_FAILURE_SKILL, params: { job: "demo-post-job", step: "score" } },
    });
    expect((d["options"] as { label: string }[]).map((o) => o.label)).toEqual([...FAILURE_OPTIONS]);
    expect(String(d.idempotency_key)).toMatch(/^run-failure:[0-9a-f]{16}:2026-11-27$/);
    // Quiver's run record carries the same produced list.
    expect((fake.runs[0]!.summary as { produced: unknown[] }).produced).toHaveLength(2);
  });

  it("groups the same failure across jobs on one day, and asks again once the first was answered", async () => {
    const { fake, client } = await agentQuiver();
    const fail = (tail: string) => new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge(tail)]);
    const first = await runJob({ job: postJob }, deps(client, fail("one reason")));
    const second = await runJob({ job: otherJob }, deps(client, fail("a different, longer reason with 42 numbers")));
    expect(fake.decisions).toHaveLength(1);
    expect(second.decisionIds).toEqual(first.decisionIds);
    const comments = fake.decisions[0]!["comments"] as { body: string }[];
    expect(comments[0]!.body).toContain("demo-post-other failed the same way at the scoring step");
    expect((fake.runs[1]!.summary as { produced: { id: string }[] }).produced.map((p) => p.id)).toContain(first.decisionIds[0]);

    fake.answer(first.decisionIds[0]!, { choice: "pick", text: "dismiss" });
    const third = await runJob({ job: postJob, force: true }, deps(client, fail("again")));
    expect(fake.decisions).toHaveLength(2);
    expect(third.decisionIds[0]).not.toBe(first.decisionIds[0]);
    expect(fake.decisions[1]!.idempotency_key).toBe(`${fake.decisions[0]!.idempotency_key}:2`);
  });

  it("with a person's key, groups a repeated failure without commenting (Quiver would take it as an answer)", async () => {
    const { fake, client } = await fakeQuiver();
    const fail = (tail: string) => new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge(tail)]);
    const first = await runJob({ job: postJob }, deps(client, fail("one reason")));
    const second = await runJob({ job: otherJob }, deps(client, fail("another reason")));
    expect(fake.decisions).toHaveLength(1);
    expect(second.decisionIds).toEqual(first.decisionIds);
    expect((fake.decisions[0]!["comments"] as unknown[] | undefined) ?? []).toHaveLength(0);
    expect(fake.decisions[0]!.status).toBe("pending");
  });

  it("keeps auth and spend-cap failures as their own decisions", async () => {
    const { fake, client } = await fakeQuiver();
    fake.daySpend = 19.99;
    const adapter = new ScriptedAdapter([{ ...finish({ output: "P" }), usage: { inputTokens: 100_000, outputTokens: 0 } }]);
    await runJob({ job: postJob }, deps(client, adapter));
    expect(fake.decisions[0]).toMatchObject({ type: "answer" });
  });

  it("writes plain summaries and short reasons", () => {
    expect(failureSummary("agent", new TimeoutError("timed out"))).toMatch(/ran out of time at the drafting step/);
    expect(failureSummary("context", new RateLimitError("quiver"))).toMatch(/^Quiver kept turning/);
    expect(failureSummary("agent", new TypeError("x is undefined"))).toMatch(/bug in the agent, not your setup/);
    expect(failureSummary("pre", new Error("nope"))).toBe("The preparation step failed. A retry may work; if it fails again, this looks like a bug in the agent.");
    expect(shortError('{"a":1}')).toBe("The model's output could not be read.");
    const long = shortError("word ".repeat(200));
    expect(long.length).toBeLessThanOrEqual(300);
    expect(long.endsWith("…")).toBe(true);
    const a = failureFingerprint("score", new Error("x"), 'unterminated JSON in model output: {"a":1');
    const b = failureFingerprint("score", new Error("x"), 'unterminated JSON in model output: {"b":[2,3');
    expect(a).toBe(b);
    expect(failureFingerprint("agent", new Error("x"), "unterminated JSON in model output: {")).not.toBe(a);
    expect(failureKey(a, "2026-12-04")).not.toMatch(/^(auto:|score:)|#/);
    expect(new StepError("score", new Error("e")).step).toBe("score");
  });
});

describe("carry-out of a run-failure decision", () => {
  const failure = (over: Partial<Decision>): Decision =>
    ({ id: "dec_f", type: "pick_one", question: "demo-post-job failed at the scoring step. What should the agent do?", status: "answered", options: FAILURE_OPTIONS.map((label) => ({ key: label.toLowerCase().replace(/ /g, "-"), label })), action: { skill: RUN_FAILURE_SKILL, params: { job: "demo-post-job", step: "score" } }, ...over }) as Decision;

  it("routes each option", () => {
    expect(planFor(failure({ answer: { choice: "pick", text: "retry-now" } }))).toEqual({ kind: "retry_job", job: "demo-post-job", replayable: true });
    expect(planFor(failure({ answer: { choice: "pick", text: "pause-this-job" } }))).toEqual({ kind: "pause_job", job: "demo-post-job", step: "score" });
    expect(planFor(failure({ answer: { choice: "pick", text: "dismiss" } }))).toEqual({ kind: "complete_no" });
    expect(planFor(failure({ answer: { choice: "yes_with_changes", note: "hmm" } }))).toEqual({ kind: "complete_no" });
    expect(planFor(failure({ answer: { choice: "pick", text: "retry-now" }, action: { skill: RUN_FAILURE_SKILL, params: {} } })).kind).toBe("invalid");
  });

  async function failedTwice() {
    const q = await agentQuiver({ now: fixedNow() });
    const fail = () => new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge("x")]);
    const first = await runJob({ job: postJob }, deps(q.client, fail()));
    await runJob({ job: otherJob }, deps(q.client, fail()));
    return { ...q, id: first.decisionIds[0]! };
  }

  it("Pause this job pauses every job that failed this way, with a readable reason", async () => {
    const { fake, client, id } = await failedTwice();
    fake.answer(id, { choice: "pick", text: "pause-this-job" });
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.summary!.done).toEqual([id]);
    expect(fake.paused.get("demo-post-job")).toMatch(/^The scoring step failed; paused from Quiver's decision/);
    expect(fake.paused.has("demo-post-other")).toBe(true);
    expect(fake.decisions.find((d) => d.id === id)).toMatchObject({ status: "done", note: "Paused demo-post-job, demo-post-other." });
  });

  it("Retry now runs each job again, forced, under its own run", async () => {
    const { fake, client, id } = await failedTwice();
    fake.answer(id, { choice: "pick", text: "retry-now" });
    const ok = () => [finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")];
    const adapter = new ScriptedAdapter([...ok(), ...ok()]);
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.summary!.done).toEqual([id]);
    expect(fake.runs.filter((r) => r.status === "done" && r.job.startsWith("demo-post")).map((r) => r.job).sort()).toEqual(["demo-post-job", "demo-post-other"]);
    expect(String(fake.decisions.find((d) => d.id === id)!["note"])).toBe("Retried: demo-post-job ran again and finished; demo-post-other ran again and finished.");
  });

  it("Dismiss closes it with nothing done", async () => {
    const { fake, client, id } = await failedTwice();
    fake.answer(id, { choice: "pick", text: "dismiss" });
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.summary!.declined).toEqual([id]);
    expect(fake.paused.size).toBe(0);
  });

  it("a retry that can never fit the host's limit is said so once per job and left answered, like a rerun", async () => {
    const { fake, client, id } = await failedTwice();
    fake.answer(id, { choice: "pick", text: "retry-now" });
    const big = new Map([...jobs].map(([k, j]) => [k, { ...j, timeoutSec: 5000 }]));
    const ack = await client.createDecision({ type: "yes_no", question: "Noted?", idempotency_key: "ack", created_by: "artemis:x", action: { skill: "artemis:acknowledge", params: {} } });
    fake.answer(ack, { choice: "yes" });
    const cycle = () => runCarryoutCycle(makeConfig({ host: "vercel" }), { quiver: client, jobs: big, sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    const res = await cycle();
    const message = (job: string) => `${job} can't finish before the agent's 260 s cutoff on Vercel Hobby, so carry-out won't rerun it, and the decision stays answered. Raise the plan, or run it by hand with npm run run -- ${job} --force.`;
    expect(res.summary!.left).toEqual([id]);
    expect(res.summary!.done).toEqual([]);
    expect(res.summary!.declined).toEqual([ack]);
    const decision = fake.decisions.find((d) => d.id === id)!;
    expect(decision).toMatchObject({ status: "answered" });
    expect(decision["error"]).toBeFalsy();
    const said = () => (decision["comments"] as { body: string }[]).map((c) => c.body).filter((b) => /can't finish before/.test(b));
    expect(said()).toEqual([message("demo-post-job"), message("demo-post-other")]);
    await cycle();
    expect(said()).toHaveLength(2);
    expect(fake.runs.filter((r) => r.status === "done" && r.job.startsWith("demo-post"))).toHaveLength(0);
  });

  it.each([60, 170, 240, 299, 300, 600, 5000])("a %s s retry job is never closed by the estimate", async (timeoutSec) => {
    const { fake, client, id } = await failedTwice();
    fake.answer(id, { choice: "pick", text: "retry-now" });
    const sized = new Map([...jobs].map(([k, j]) => [k, { ...j, timeoutSec }]));
    const res = await runCarryoutCycle(makeConfig({ host: "vercel" }), { quiver: client, jobs: sized, sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    const decision = fake.decisions.find((d) => d.id === id)!;
    if (timeoutSec >= 300) {
      expect(decision["status"]).toBe("answered");
      expect(res.summary!.left).toEqual([id]);
    }
    expect(decision["error"]).toBeFalsy();
    expect(String(decision["note"] ?? "")).not.toMatch(/can't finish within the host's time limit/);
  });

  it("a retry that fits a cycle but not the time left waits, without holding up the rest", async () => {
    const { fake, client, id } = await failedTwice();
    fake.answer(id, { choice: "pick", text: "retry-now" });
    const ack = await client.createDecision({ type: "yes_no", question: "Noted?", idempotency_key: "ack", created_by: "artemis:x", action: { skill: "artemis:acknowledge", params: {} } });
    fake.answer(ack, { choice: "yes" });
    // The cycle has 900 s; by the time it reaches the retry, 600 s are gone: the retry's own
    // calls fit, its 600 s job does not.
    const start = fixedNow()().getTime();
    let calls = 0;
    const now = () => new Date(start + (calls++ === 0 ? 0 : 600_000));
    const runJobs: string[] = [];
    const res = await runCarryout({
      quiver: client,
      outbound: {} as never,
      rerunSkill: async () => ({}),
      runJob: async (job) => (runJobs.push(job), { status: "done" }),
      jobMs: () => 600_000,
      sleep: async () => undefined,
      now,
      deadline: new Date(start + 900_000),
    });
    expect(res.left).toEqual([id]);
    expect(res.declined).toEqual([ack]);
    expect(runJobs).toEqual([]);
    expect(fake.decisions.find((d) => d.id === id)).toMatchObject({ status: "answered" });
  });
});

describe("review fixes: retries", () => {
  it("the shortest interval still carries out an approved decision", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const ack = await client.createDecision({ type: "yes_no", question: "Noted?", idempotency_key: "ack5", created_by: "artemis:x", action: { skill: "artemis:acknowledge", params: {} } });
    fake.answer(ack, { choice: "yes" });
    const res = await runCarryoutCycle(makeConfig({ carryout: { everyMinutes: 11 } }), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.summary!.declined).toEqual([ack]);
    expect(res.summary!.left).toEqual([]);
  });

  it("a shared retry keeps the decision answered until every job has had its attempt", async () => {
    const q = await fakeQuiver({ now: fixedNow() });
    const fail = () => new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge("x")]);
    const first = await runJob({ job: postJob }, deps(q.client, fail()));
    await runJob({ job: otherJob }, deps(q.client, fail()));
    const id = first.decisionIds[0]!;
    q.fake.answer(id, { choice: "pick", text: "retry-now" });
    const start = fixedNow()().getTime();
    const ran: string[] = [];
    // The cycle has 900 s; the first retry uses 700 s of it.
    const cycle = (clock: () => Date) =>
      runCarryout({ quiver: q.client, outbound: {} as never, rerunSkill: async () => ({}), runJob: async (job) => (ran.push(job), { status: "done" }), jobMs: () => 600_000, sleep: async () => undefined, now: clock, deadline: new Date(clock().getTime() + 900_000) });
    const one = await cycle(() => new Date(start + (ran.length === 0 ? 0 : 700_000)));
    expect(ran).toEqual(["demo-post-job"]);
    expect(one.left).toEqual([id]);
    expect(q.fake.decisions.find((d) => d.id === id)).toMatchObject({ status: "answered" });
    // The next cycle runs only the job still waiting, then closes the decision.
    const two = await cycle(() => new Date(start + 1_800_000));
    expect(ran).toEqual(["demo-post-job", "demo-post-other"]);
    expect(two.done).toEqual([id]);
    expect(String(q.fake.decisions.find((d) => d.id === id)!["note"])).toBe("Retried: demo-post-other ran again and finished; demo-post-job had its attempt in an earlier cycle.");
  });

  it("a deploy-triggered failure is retried with its original event and audience, as its own decision", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const hookJob = defineJob({ name: "change-pipeline", skill: "demo-post", webhook: "deploy", tools: ["quiver.read"], timeoutSec: 60, hosted: true, pre: async (ctx) => (ctx.inputs["event"] ? { changes: [ctx.inputs["event"]] } : { skip: "no GitHub token for polling" }) });
    const event = { repo: "acme/app", sha: "abc123", kind: "merge" };
    const failed = await runJob({ job: hookJob, inputs: { event }, audience: "platform-engineers" }, deps(client, new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge("x")])));
    const id = failed.decisionIds[0]!;
    const d = fake.decisions.find((x) => x.id === id)!;
    expect(d["action"]).toMatchObject({ params: { job: "change-pipeline", inputs: { event }, audience: "platform-engineers" } });
    expect(String(d.idempotency_key)).toMatch(new RegExp(`:run-${failed.runId}$`));
    fake.answer(id, { choice: "pick", text: "retry-now" });
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs: new Map([["change-pipeline", hookJob]]), adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.summary!.done).toEqual([id]);
    const prompt = (adapter.requests[0]!.req.messages[0]!.content[0] as { text: string }).text;
    expect(prompt).toContain("abc123");
    expect(String(fake.decisions.find((x) => x.id === id)!["note"])).toBe("Retried: change-pipeline ran again and finished.");
  });

  it("a retry that finds nothing to do says so instead of claiming it finished", async () => {
    const { fake, client, id } = await (async () => {
      const q = await fakeQuiver({ now: fixedNow() });
      const r = await runJob({ job: postJob }, deps(q.client, new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge("x")])));
      return { ...q, id: r.decisionIds[0]! };
    })();
    fake.answer(id, { choice: "pick", text: "retry-now" });
    const skipping = new Map([["demo-post-job", defineJob({ ...postJob, pre: async () => ({ skip: "no GitHub token for polling" }) })]]);
    await runCarryoutCycle(makeConfig(), { quiver: client, jobs: skipping, sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(String(fake.decisions.find((x) => x.id === id)!["note"])).toBe("Retried: demo-post-job ran again and found nothing to do (demo-post: nothing new (no GitHub token for polling)).");
  });

  it("a retried job counts the cycle's unrecorded spend toward the day cap, and the cycle counts the retry's", async () => {
    // runJob side: spend Quiver hasn't recorded yet still counts.
    const a = await fakeQuiver();
    a.fake.daySpend = 19;
    const none = new ScriptedAdapter([]);
    const out = await runJob({ job: postJob }, { ...deps(a.client, none), extraDaySpendUsd: 1 });
    expect(out.status).toBe("failed");
    expect(none.requests).toHaveLength(0);
    expect(String(a.fake.decisions[0]!["question"])).toContain("day spend cap");

    // Carry-out side: a rerun's cost counts for the retry carried out after it in the same cycle.
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const failed = await runJob({ job: postJob }, deps(client, new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), cutJudge("x")])));
    const retryId = failed.decisionIds[0]!;
    fake.answer(retryId, { choice: "pick", text: "retry-now" }, "2026-11-27T09:00:00.000Z");
    const rerun = await client.createDecision({ type: "answer", question: "Which week?", idempotency_key: "rr", created_by: "artemis:demo-post", action: { skill: "demo-post", params: {} } });
    fake.answer(rerun, { choice: "text", text: "last week" }, "2026-11-27T09:30:00.000Z");
    // The rerun's first call costs 1.5 and crosses the cap; Quiver hasn't recorded that spend, so only
    // the cycle's own count (extraDaySpendUsd, carried forward by addDaySpend) stops the retry.
    fake.daySpend = 19.9;
    const runsBefore = fake.runs.length;
    const adapter = new ScriptedAdapter([{ ...finish({ output: "P" }), usage: { inputTokens: 500_000, outputTokens: 0 } }, judge([5, 4]), text("1. ok")]);
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, adapterFactory: factoryFor(adapter), sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(adapter.requests).toHaveLength(1);
    // The retry was carried out after the capped rerun, and refused at the cap before any model call.
    expect(fake.runs.length).toBeGreaterThan(runsBefore + 2);
    expect(fake.decisions.some((d) => /^demo-post-job stopped at the day spend cap/.test(String(d["question"])))).toBe(true);
    expect(res.summary!.left).toContain(retryId);
  });
});

describe("carry-out host and lock", () => {
  it("records carry-out as a runner run with a lock below the cycle", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const res = await runCarryoutCycle(makeConfig(), { quiver: client, jobs, sink: new MemorySink(), env: {}, now: fixedNow(), sleep: async () => undefined });
    expect(res.status).toBe("done");
    const run = fake.runs.find((r) => r.job === "carryout")!;
    expect(run.host).toBe("runner");
    // The lock (timeout plus five minutes) ends before the next 30-minute cycle starts.
    const lockSec = (Date.parse(run.lock_until) - Date.parse(run.started_at)) / 1000;
    expect(lockSec).toBeLessThan(30 * 60);
    expect(fake.runs.find((r) => r.job === "carryout")!.usage).toEqual([]);
  });

  it("keeps the timeout under the cycle for shorter cycles", () => {
    expect(carryoutTimeoutSec(makeConfig({ carryout: { everyMinutes: 30 } }))).toBe(900);
    expect(carryoutTimeoutSec(makeConfig({ carryout: { everyMinutes: 15 } }))).toBe(540);
    // 11 runs every 12 minutes (an even cron interval).
    expect(carryoutTimeoutSec(makeConfig({ carryout: { everyMinutes: 11 } }))).toBe(360);
    expect(carryoutTimeoutSec(makeConfig({ host: "vercel", carryout: { everyMinutes: 11 } }))).toBe(300);
    // Vercel runs carry-out no more often than the plan's shortest schedule (Hobby: 15 minutes).
    expect(carryoutTimeoutSec(makeConfig({ host: "vercel", carryout: { everyMinutes: 30 } }))).toBe(300);
    expect(carryoutTimeoutSec(makeConfig({ host: "vercel", vercel: { plan: "pro" }, carryout: { everyMinutes: 30 } }))).toBe(800);
    expect(carryoutTimeoutSec(makeConfig({ host: "vercel", vercel: { plan: "enterprise" }, carryout: { everyMinutes: 30 } }))).toBe(800);
    expect(carryoutTimeoutSec(makeConfig({ host: "vercel", vercel: { plan: "enterprise" }, carryout: { everyMinutes: 11 } }))).toBe(360);
  });
});

describe("one log file per run", () => {
  it("writes lines from before the run id into the run's own file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-onefile-"));
    const config = makeConfig({ logs: { dir } });
    const tel = startTelemetry({ config, job: "weekly-report", runId: "local-1", redact: createRedactor([]), env: {} });
    await tel.span("step start", {}, async () => "ok");
    tel.log.event("before.id");
    tel.setRunId("run_7");
    tel.log.event("after.id");
    await tel.end("done");
    expect(readdirSync(join(dir, "weekly-report"))).toEqual(["run_7.jsonl"]);
    const lines = readFileSync(join(dir, "weekly-report", "run_7.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ event: "span", name: "step start", run_id: "run_7" });
    expect(lines.map((l) => l["event"])).toEqual(["span", "before.id", "after.id", "span"]);
  });

  it("keeps a local-* file when the start fails before an id exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-noid-"));
    const tel = startTelemetry({ config: makeConfig({ logs: { dir } }), job: "weekly-report", runId: "local-2", redact: createRedactor([]), env: {} });
    tel.log.event("run.start_failed", { error: "down" }, "error");
    tel.setRunId("bad id!");
    await tel.end("failed");
    const path = join(dir, "weekly-report", "local-2.jsonl");
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("run.start_failed");
    expect(readFileSync(path, "utf8")).toContain("run_id.unsafe");
  });
});

describe("a job's audience the workspace doesn't have", () => {
  it("runs on, notes it in the finding and logs a warning", async () => {
    const { client } = await fakeQuiver();
    const sink = new MemorySink();
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    const out = await runJob({ job: { ...postJob, audience: "buyers" } }, deps(client, adapter, sink));
    expect(out.status).toBe("done");
    expect(out.finding!.noted).toContainEqual({
      kind: "note",
      metric: "Audience 'buyers' isn't in this workspace; wrote without an audience. Add the audience in Quiver → Context or change the job's audience.",
      value: null,
      delta: null,
    });
    expect(sink.records().find((r) => r["event"] === "audience.missing")).toMatchObject({ level: "warn", audience: "buyers", fallback: "none" });
  });

  it("says it wrote for the ICP when the workspace has no audiences", async () => {
    const { fake, client } = await fakeQuiver();
    delete (fake.ws.context as Record<string, unknown>)["audiences"];
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    const out = await runJob({ job: { ...postJob, audience: "buyers" } }, deps(client, adapter));
    expect(out.finding!.noted[0]!.metric).toBe("Audience 'buyers' isn't in this workspace; wrote for the ICP instead. Add the audience in Quiver → Context or change the job's audience.");
  });

  it("says nothing when the audience exists", async () => {
    const { client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.finding!.noted).toEqual([]);
  });
});

describe("the run ledger", () => {
  it("records saves from tool results, with the decision Quiver raised for a scored save", () => {
    const ledger = new RunLedger();
    ledger.recordToolResult("get_context", { id: "ctx" });
    ledger.recordToolResult("save_artifact", { id: "a1", title: "T", url: "https://q/a1", score_route: { decision_id: "d9" } });
    ledger.recordToolResult("update_artifact", { artifact: { id: "a1" } });
    ledger.recordToolResult("save_content", { content: { id: "c1", app_url: "https://q/c1" } });
    ledger.recordToolResult("create_task", "not json");
    ledger.add({ kind: "artifact", id: "a1", url: "https://other" });
    ledger.add({ kind: "task" });
    expect(ledger.list()).toEqual([
      { kind: "artifact", id: "a1", url: "https://q/a1" },
      { kind: "decision", id: "d9" },
      { kind: "content", id: "c1", url: "https://q/c1" },
    ]);
    expect(ledger.drafts().map((d) => d.title ?? d.id)).toEqual(["T", "c1"]);
    ledger.note("x");
    ledger.note("x");
    expect(ledger.notes()).toHaveLength(1);
    expect(ledger.size).toBe(3);
  });
});
