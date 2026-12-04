import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { SKILLS_UNAVAILABLE, toServiceError } from "../src/errors.ts";
import { QuiverSkillSource, type SkillSource } from "../src/skills/loader.ts";
import { defineJob } from "../src/job.ts";
import { runJob } from "../src/runner/index.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { CATALOG, doctorFetch, factoryFor, fakeQuiver, finish, fixedNow, judge, makeConfig, ROOT, ScriptedAdapter, text, toolCall } from "./helpers.ts";

afterAll(() => rmSync(join(ROOT, "runs-test"), { recursive: true, force: true }));

const postJob = defineJob({
  name: "demo-post-job",
  skill: "demo-post",
  audience: "platform-engineers",
  schedule: "daily 07:00",
  tools: ["quiver.read", "quiver.saveArtifact"],
  timeoutSec: 60,
  hosted: true,
});

const reportJob = defineJob({
  name: "demo-report-job",
  skill: "demo-report",
  schedule: "weekly 1 09:45",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.metrics"],
  timeoutSec: 60,
  hosted: true,
  pre: async () => ({ weekStart: "2026-11-16", weekEnd: "2026-11-22" }),
});

function deps(client: Awaited<ReturnType<typeof fakeQuiver>>["client"], adapter: ScriptedAdapter, sink = new MemorySink(), now = fixedNow()) {
  return { config: makeConfig(), quiver: client, adapterFactory: factoryFor(adapter), sink, now, env: {} };
}

describe("runner: a full run", () => {
  it("runs the six steps, scores, reviews and raises a decision for a public result", async () => {
    const { fake, client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([
      toolCall("save_artifact", { type: "social_content", title: "Post", content: "Draft" }),
      finish({ output: "Relaywire delivered 99.99% of events over 90 days.", artifact_id: "artifact_2", headline: "1 draft", line: "One LinkedIn draft." }),
      judge([5, 4]),
      text("1. The close repeats the opener.\n2. Name the proof point."),
    ]);
    const sink = new MemorySink();
    const out = await runJob({ job: postJob }, deps(client, adapter, sink));
    expect(out.status).toBe("done");
    expect(out.decisionIds).toHaveLength(1);
    const decision = fake.decisions[0]!;
    expect(decision["type"]).toBe("yes_no");
    expect(decision["score"]).toBe(9);
    expect(decision["idempotency_key"]).toBe(`${out.runId}:artifact_2:0`);
    expect(String(decision["summary"])).toContain("Name the proof point");
    const run = fake.runs[0]!;
    expect(run.status).toBe("done");
    expect((run.summary as { headline: string }).headline).toBe("1 draft");
    expect((run.summary as { produced: { kind: string }[] }).produced.map((p) => p.kind)).toEqual(["artifact", "artifact", "decision"]);
    // Logs carry the run id, never the Quiver key.
    expect(sink.lines.every((l) => !l.includes("qk_agent_secret_123"))).toBe(true);
    expect(sink.records().some((r) => r["event"] === "span" && r["name"] === "job demo-post-job")).toBe(true);
    // The tools offered to the model never include context writes or code-only tools.
    const offered = adapter.requests[0]!.req.tools!.map((t) => t.name);
    expect(offered).toContain("save_artifact");
    expect(offered).not.toContain("propose_context_update");
    expect(offered).not.toContain("create_decision");
  });

  it("redrafts once when the score is low, then raises a decision", async () => {
    const { fake, client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([
      finish({ output: "A seamless post." }),
      judge([1, 1], true),
      finish({ output: "Relaywire replays any event." }),
      judge([2, 1]),
      text("1. Still thin."),
    ]);
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.status).toBe("done");
    expect(adapter.requests.filter((r) => r.req.purpose === "score")).toHaveLength(2);
    const redraftPrompt = adapter.requests[2]!.req.messages[0]!.content[0] as { text: string };
    expect(redraftPrompt.text).toContain("Redraft once");
    expect(fake.decisions[0]!["recommend"]).toBe("no");
  });

  it("goes silent when the skill has nothing new", async () => {
    const { fake, client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([finish({ nothing_new: true, line: "demo-post: nothing new (threshold 3)." })]);
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.status).toBe("done");
    expect(out.finding?.headline).toBe("0 new");
    expect(fake.decisions).toHaveLength(0);
  });

  it("computes noted deltas and ranges from metric history and marks seen after success", async () => {
    const { fake, client } = await fakeQuiver();
    // This test's own history replaces the fixture's search_clicks_28d series.
    const others = fake.metrics.filter((m) => m["metric"] !== "search_clicks_28d");
    fake.metrics.splice(0, fake.metrics.length, ...others);
    for (let i = 0; i < 8; i += 1) fake.metrics.push({ source: "search_console", metric: "search_clicks_28d", value: 10 + i, captured_at: `2026-11-1${i}` });
    const job = defineJob({ ...reportJob, pre: async () => ({ markSeen: [{ source: "listening", keys: ["m1", "m2"] }] }) });
    const adapter = new ScriptedAdapter([
      finish({ output: "Scorecard.", headline: "0 unusual moves", line: "Held.", noted: [{ metric: "search clicks, 28d", value: 18, slug: "search_clicks_28d", source: "search_console" }, { metric: "position", value: 9 }] }),
      judge([4, 4]),
    ]);
    const out = await runJob({ job }, deps(client, adapter));
    expect(out.finding?.noted[0]).toEqual({ metric: "search clicks, 28d", value: 18, delta: 1, range: "unusual" });
    expect(out.finding?.noted[1]).toMatchObject({ range: "not established" });
    expect(fake.seen.get("listening")).toEqual(["m1", "m2"]);
  });

  it("skips quietly when pre() says so", async () => {
    const { fake, client } = await fakeQuiver();
    const job = defineJob({ ...reportJob, pre: async () => ({ skip: "no new merges", markSeen: [{ source: "deploy:o/r", keys: ["abc"] }] }) });
    const out = await runJob({ job }, deps(client, new ScriptedAdapter([])));
    expect(out.finding?.line).toContain("nothing new (no new merges)");
    expect(fake.seen.get("deploy:o/r")).toEqual(["abc"]);
  });

  it("asks for a rubric when neither the workspace nor the catalog has one", async () => {
    const { fake, client } = await fakeQuiver();
    fake.ws.rubrics.splice(0, fake.ws.rubrics.length);
    const out = await runJob({ job: reportJob }, deps(client, new ScriptedAdapter([])));
    expect(out.status).toBe("done");
    expect(fake.decisions[0]!["type"]).toBe("answer");
    expect(String(fake.decisions[0]!["question"])).toContain("rubric for demo-report");
  });

  it("scores against the shipped rubric get_skill returns when the workspace has none", async () => {
    const { fake, client } = await fakeQuiver();
    fake.ws.rubrics.splice(0, fake.ws.rubrics.length);
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    const sink = new MemorySink();
    const out = await runJob({ job: postJob }, deps(client, adapter, sink));
    expect(out.status).toBe("done");
    expect(sink.records().find((r) => r["event"] === "context.loaded")?.["rubric_source"]).toBe("shipped");
    expect(adapter.requests[0]!.req.system).toContain("Relaywire replays every webhook");
  });

  it("falls back to run_started under the job's name when get_skill opens no run", async () => {
    const { fake, client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([finish({ output: "Relaywire delivered 99.99% of events." }), judge([5, 4]), text("1. ok")]);
    const sink = new MemorySink();
    const out = await runJob({ job: postJob }, { ...deps(client, adapter, sink), env: { ARTEMIS_SKILLS_DIR: CATALOG } });
    expect(out.status).toBe("done");
    expect(fake.runs.map((r) => r.job)).toEqual(["demo-post-job"]);
    expect(sink.records().find((r) => r["event"] === "run.started")?.["run_from"]).toBe("run_started");
  });
});

describe("runner: lock and crash recovery", () => {
  it("refuses while another run holds an unexpired lock, even with force", async () => {
    let now = new Date("2026-11-27T10:00:00Z");
    const { fake, client } = await fakeQuiver({ now: () => now });
    fake.runStarted("demo-post-job", 60, false);
    now = new Date("2026-11-27T10:05:00Z");
    const out = await runJob({ job: postJob, force: true }, deps(client, new ScriptedAdapter([]), new MemorySink(), () => now));
    expect(out.status).toBe("refused");
    expect(out.reason).toBe("locked");
    expect(fake.decisions).toHaveLength(0);
  });

  it("marks an expired lock failed, opens the failure decision, and starts fresh", async () => {
    let now = new Date("2026-11-27T10:00:00Z");
    const { fake, client } = await fakeQuiver({ now: () => now });
    const dead = fake.runStarted("demo-post-job", 60, false)["run_id"] as string;
    now = new Date("2026-11-27T10:07:00Z"); // timeout 60s + 5 min has passed
    const adapter = new ScriptedAdapter([finish({ output: "Post." }), judge([5, 5]), text("1. ok")]);
    const out = await runJob({ job: postJob }, deps(client, adapter, new MemorySink(), () => now));
    expect(out.status).toBe("done");
    expect(fake.runs.find((r) => r.id === dead)).toMatchObject({ status: "failed", error: "lock expired" });
    const lockDecision = fake.decisions.find((d) => String(d["question"]).includes(dead));
    expect(lockDecision?.["type"]).toBe("answer");
    expect(lockDecision?.["idempotency_key"]).toBe(`${dead}:lock-expired`);
  });

  it("refuses a second daily run the same day unless forced, through get_skill and run_started alike", async () => {
    // No dailyJobs: get_skill passes the job's schedule, which is what makes it cadenced.
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const r = fake.runStarted("demo-post-job", 60, false);
    fake.tools["run_finished"]!.handler({ run_id: r["run_id"], status: "done", cost: 0 });
    const refused = await runJob({ job: postJob }, deps(client, new ScriptedAdapter([])));
    expect(refused).toMatchObject({ status: "refused", reason: "already_ran_today" });
    const forced = await runJob({ job: postJob, force: true }, deps(client, new ScriptedAdapter([finish({ output: "P" }), judge([5, 5]), text("1. ok")])));
    expect(forced.status).toBe("done");
    const local = { env: { ARTEMIS_SKILLS_DIR: CATALOG } };
    expect((await runJob({ job: postJob }, { ...deps(client, new ScriptedAdapter([])), ...local })).status).toBe("refused");
    const forcedLocal = await runJob({ job: postJob, force: true }, { ...deps(client, new ScriptedAdapter([finish({ output: "P" }), judge([5, 5]), text("1. ok")])), ...local });
    expect(forcedLocal.status).toBe("done");
  });

  it("passes the job's name, timeout and schedule to get_skill", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    await runJob({ job: postJob }, deps(client, new ScriptedAdapter([finish({ output: "P" }), judge([5, 5]), text("1. ok")])));
    const run = fake.runs[0]!;
    expect(run.job).toBe("demo-post-job");
    expect(Date.parse(run.lock_until) - Date.parse(run.started_at)).toBe((60 + 300) * 1000);
  });

  it("replays decisions idempotently on a repeated run id", async () => {
    const { fake, client } = await fakeQuiver();
    const a = await client.createDecision({ type: "yes_no", question: "Q?", idempotency_key: "run_1:art:0", created_by: "artemis:x" });
    const b = await client.createDecision({ type: "yes_no", question: "Q?", idempotency_key: "run_1:art:0", created_by: "artemis:x" });
    expect(a).toBe(b);
    expect(fake.decisions).toHaveLength(1);
  });
});

describe("runner: skill loading failures", () => {
  it("a Quiver without the skill tools fails the run with one answer decision and pauses the job", async () => {
    const { fake, client } = await fakeQuiver();
    delete fake.tools["get_skill"];
    const out = await runJob({ job: postJob }, deps(client, new ScriptedAdapter([])));
    expect(out).toMatchObject({ status: "failed", reason: SKILLS_UNAVAILABLE });
    expect(fake.decisions).toHaveLength(1);
    expect(fake.decisions[0]).toMatchObject({ type: "answer", question: SKILLS_UNAVAILABLE });
    expect(fake.paused.get("demo-post-job")).toMatch(/^skills unavailable/);
    expect(fake.decisions[0]!.idempotency_key).toBe("demo-post-job:skills-unavailable:2026-11-27");
    // Resumed, then Quiver loses the skill tools again on a later day: a new decision, not the old one.
    fake.paused.delete("demo-post-job");
    const later = await runJob({ job: postJob }, deps(client, new ScriptedAdapter([]), new MemorySink(), fixedNow("2026-11-29T10:00:00.000Z")));
    expect(later.decisionIds).toHaveLength(1);
    expect(later.decisionIds[0]).not.toBe(fake.decisions[0]!.id);
    expect(fake.decisions.map((d) => d.idempotency_key)).toEqual(["demo-post-job:skills-unavailable:2026-11-27", "demo-post-job:skills-unavailable:2026-11-29"]);
    expect(fake.paused.has("demo-post-job")).toBe(true);
    // Listed but answering "unknown tool" is the same failure; the decision is not repeated.
    const second = await fakeQuiver();
    second.fake.failures.set("get_skill", "unknown tool get_skill");
    const again = await runJob({ job: postJob }, deps(second.client, new ScriptedAdapter([])));
    expect(again.reason).toBe(SKILLS_UNAVAILABLE);
    expect(second.fake.decisions.map((d) => d["question"])).toEqual([SKILLS_UNAVAILABLE]);
    // doctor resumes the job once Quiver serves the skill tools.
    second.fake.failures.delete("get_skill");
    const checks = await doctor(makeConfig(), [postJob], { fetch: doctorFetch(), connectQuiver: async () => second.client, env: {}, which: () => true });
    expect(checks.find((c) => c.name === "resumed demo-post-job")).toBeTruthy();
    expect(second.fake.paused.size).toBe(0);
  });

  it("closes the run get_skill opened when loading fails after it (resource fetch, payload shape)", async () => {
    const { fake, client } = await fakeQuiver();
    const real = new QuiverSkillSource(client);
    const split: SkillSource = {
      origin: "quiver",
      listSkills: (o) => real.listSkills(o),
      getSkill: async (n, o) => ({ ...(await real.getSkill(n, o)), rubric: null, resources: [{ uri: "artemis://skills/demo-post/rubric", kind: "rubric" }] }),
      readResource: async () => {
        throw new Error("resource gone");
      },
    };
    const out = await runJob({ job: postJob }, { ...deps(client, new ScriptedAdapter([])), skills: split });
    expect(out.status).toBe("failed");
    expect(out.runId).toBe(fake.runs[0]!.id);
    expect(fake.runs[0]).toMatchObject({ status: "failed", failed_step: "start", error: "resource gone" });

    const shape = await fakeQuiver();
    const original = shape.fake.tools["get_skill"]!.handler;
    shape.fake.tools["get_skill"]!.handler = async (a) => ({ ...((await original(a)) as Record<string, unknown>), skill: 42 });
    const bad = await runJob({ job: postJob }, deps(shape.client, new ScriptedAdapter([])));
    expect(bad.status).toBe("failed");
    expect(shape.fake.runs[0]).toMatchObject({ status: "failed", failed_step: "start" });
  });

  it("logs where a refused run came from", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    fake.runStarted("demo-post-job", 60, false);
    const sink = new MemorySink();
    await runJob({ job: postJob }, deps(client, new ScriptedAdapter([]), sink));
    expect(sink.records().find((r) => r["event"] === "run.refused")?.["run_from"]).toBe("get_skill");
    const local = new MemorySink();
    await runJob({ job: postJob }, { ...deps(client, new ScriptedAdapter([]), local), env: { ARTEMIS_SKILLS_DIR: CATALOG } });
    expect(local.records().find((r) => r["event"] === "run.refused")?.["run_from"]).toBe("run_started");
  });
});

describe("runner: auth failures", () => {
  it("a 401 from the model provider fails the step, opens one answer decision and pauses the job", async () => {
    const { fake, client } = await fakeQuiver();
    const adapter = new ScriptedAdapter([], () => {
      throw toServiceError("anthropic", Object.assign(new Error("invalid x-api-key"), { status: 401 }));
    });
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("auth anthropic");
    const run = fake.runs[0]!;
    expect(run).toMatchObject({ status: "failed", failed_step: "agent", error: "auth anthropic" });
    expect(fake.decisions).toHaveLength(1);
    expect(fake.decisions[0]!["type"]).toBe("answer");
    expect(fake.decisions[0]!["action"]).toEqual({ skill: "artemis:resume-job", params: { job: "demo-post-job", service: "anthropic" } });
    expect(fake.paused.get("demo-post-job")).toBe("auth anthropic");
    // Paused jobs are skipped: the next trigger is refused without a retry loop.
    const next = await runJob({ job: postJob }, deps(client, new ScriptedAdapter([])));
    expect(next.status).toBe("refused");
    expect(next.reason).toMatch(/paused/);
    expect(fake.decisions).toHaveLength(1);
  });

  it("a 403 from Quiver mid-run fails the run at the context step without a decision loop", async () => {
    const { fake, client } = await fakeQuiver();
    fake.failures.set("get_context", "auth");
    const out = await runJob({ job: postJob }, deps(client, new ScriptedAdapter([])));
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("auth quiver");
    expect(fake.runs[0]).toMatchObject({ status: "failed", failed_step: "context" });
    expect(fake.decisions).toHaveLength(0);
  });

  it("an unreachable Quiver at start fails without work", async () => {
    const { fake, client } = await fakeQuiver();
    fake.failures.set("get_skill", "down");
    const out = await runJob({ job: postJob }, deps(client, new ScriptedAdapter([])));
    expect(out.status).toBe("failed");
    expect(out.runId).toBeNull();
    fake.failures.delete("get_skill");
    fake.failures.set("run_started", "down");
    const local = await runJob({ job: postJob }, { ...deps(client, new ScriptedAdapter([])), env: { ARTEMIS_SKILLS_DIR: CATALOG } });
    expect(local).toMatchObject({ status: "failed", runId: null });
  });

  it("a spend cap crossing fails the job with a decision", async () => {
    const { fake, client } = await fakeQuiver();
    fake.daySpend = 19.99;
    const adapter = new ScriptedAdapter([{ ...finish({ output: "P" }), usage: { inputTokens: 100_000, outputTokens: 0 } }]);
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.status).toBe("failed");
    expect(String(fake.decisions[0]!["question"])).toContain("day spend cap");
    expect(fake.paused.size).toBe(0);
  });

  it("fails closed when spend cannot be read: the job fails with a decision and calls no model", async () => {
    const { fake, client } = await fakeQuiver();
    fake.failures.set("spend", "spend table unavailable");
    const adapter = new ScriptedAdapter([]);
    const out = await runJob({ job: postJob }, deps(client, adapter));
    expect(out.status).toBe("failed");
    expect(adapter.requests).toHaveLength(0);
    expect(fake.runs[0]).toMatchObject({ status: "failed", failed_step: "start" });
    expect(fake.decisions[0]).toMatchObject({ type: "pick_one", summary: expect.stringMatching(/spend/) });
  });

  it("reads today's spend with Quiver's period name", async () => {
    const { fake, client } = await fakeQuiver();
    fake.daySpend = 1.5;
    expect(await client.spend("today")).toBe(1.5);
    await expect(client.spend("day" as never)).rejects.toThrow(/period/);
  });
});
