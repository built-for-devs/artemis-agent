import { describe, expect, it } from "vitest";
import { AuthError, ForbiddenToolError, QuiverToolError, QuiverUnreachableError } from "../src/errors.ts";
import { cadenceOf, QuiverClient, unwrapList } from "../src/quiver/client.ts";
import { CODE_ONLY_TOOLS, FORBIDDEN_TOOLS, QUIVER_SCOPES, quiverToolsForScopes } from "../src/quiver/tools.ts";
import { buildRegistry } from "../src/runner/tools.ts";
import { loadSkill } from "../src/skills/loader.ts";
import { fakeQuiver, makeConfig, PLUGIN } from "./helpers.ts";

describe("context is read-only to the agent", () => {
  it("the client never lists apply_context_update, propose_context_update or action_proposal", async () => {
    const { client } = await fakeQuiver();
    const server = await client.serverToolNames();
    for (const t of FORBIDDEN_TOOLS) expect(server).toContain(t);
    const listed = (await client.listTools()).map((t) => t.name);
    for (const t of [...FORBIDDEN_TOOLS, "answer_decision"]) expect(listed).not.toContain(t);
  });

  it("the client refuses to call them", async () => {
    const { client, fake } = await fakeQuiver();
    for (const t of [...FORBIDDEN_TOOLS, "answer_decision"]) await expect(client.call(t, {})).rejects.toBeInstanceOf(ForbiddenToolError);
    expect(fake.writes.filter((w) => FORBIDDEN_TOOLS.includes(w.tool))).toHaveLength(0);
  });

  it("no job scope maps to them, and the model's tool list never contains them", async () => {
    const every = quiverToolsForScopes(Object.keys(QUIVER_SCOPES));
    for (const t of [...FORBIDDEN_TOOLS, ...CODE_ONLY_TOOLS]) expect(every).not.toContain(t);
    const { client } = await fakeQuiver();
    const skill = await loadSkill("demo-post", PLUGIN);
    const reg = await buildRegistry({ scopes: Object.keys(QUIVER_SCOPES), quiver: client, skill, config: makeConfig(), plugin: PLUGIN });
    const names = reg.names();
    expect(names).toContain("get_context");
    expect(names).toContain("finish");
    for (const t of [...FORBIDDEN_TOOLS, "answer_decision", "create_decision", "complete_decision", "run_started"]) expect(names).not.toContain(t);
  });
});

describe("Quiver client", () => {
  it("maps auth text, tool errors and network failures", async () => {
    const { client, fake } = await fakeQuiver();
    fake.failures.set("get_context", "auth");
    await expect(client.getContext()).rejects.toBeInstanceOf(AuthError);
    fake.failures.set("list_competitors", "something broke");
    await expect(client.call("list_competitors")).rejects.toBeInstanceOf(QuiverToolError);
    fake.failures.set("spend", "down");
    await expect(client.spend("today")).rejects.toBeInstanceOf(QuiverUnreachableError);
    expect(QuiverClient.mapError(Object.assign(new Error("x"), { code: 401 }))).toBeInstanceOf(AuthError);
    expect(QuiverClient.mapError(Object.assign(new Error("Server error"), { code: 503 }))).toBeInstanceOf(QuiverUnreachableError);
    expect(QuiverClient.mapError(new Error("plain"))).not.toBeInstanceOf(AuthError);
  });

  it("sends the job's cadence to run_started and applies Quiver's already-ran-today refusal", async () => {
    const { client, fake } = await fakeQuiver();
    const first = await client.runStarted("weekly-job", 60, false, "weekly");
    expect(first.status).toBe("started");
    if (first.status !== "started") throw new Error("not started");
    fake.tools["run_finished"]!.handler({ run_id: first.runId, status: "done", cost: 0 });
    expect(await client.runStarted("weekly-job", 60, false, "weekly")).toEqual({ status: "refused", reason: "already_ran_today", expiredRunIds: [] });
    expect((await client.runStarted("weekly-job", 60, true, "weekly")).status).toBe("started");
    expect((await client.runStarted("weekly-job-other", 60, false, "other")).status).toBe("started");
  });

  it("maps a job schedule to its cadence", () => {
    expect(cadenceOf("daily 07:30")).toBe("daily");
    expect(cadenceOf("weekly 1 09:45")).toBe("weekly");
    expect(cadenceOf("every 30m")).toBe("other");
    expect(cadenceOf(undefined)).toBe("other");
  });

  it("reads typed results", async () => {
    const { client, fake } = await fakeQuiver();
    expect((await client.getContext())["productCategory"]).toBe("Webhook infrastructure");
    expect(await client.getRubric("missing-type")).toBeNull();
    expect(await client.getRubric("content-strategy")).toBeTruthy();
    const started = await client.runStarted("j", 60, false);
    expect(started.status).toBe("started");
    fake.paused.set("p", "auth treg");
    expect(await client.runStarted("p", 60, false)).toEqual({ status: "refused", reason: "paused", expiredRunIds: [] });
    await client.markSeen("s", []);
    await client.markSeen("s", ["a"]);
    expect(await client.lastSeen("s", ["a", "b"])).toEqual({ lastKey: "a", seen: ["a"] });
    expect(await client.spend("today")).toBe(0);
    await client.pauseJob("j", "auth x");
    expect(await client.listJobs()).toEqual(expect.arrayContaining([{ job: "j", paused: true, paused_reason: "auth x" }]));
    await client.resumeJob("j");
    expect(fake.paused.has("j")).toBe(false);
    expect((await client.listRuns({ job: "j" })).length).toBe(1);
    fake.metrics.push({ metric: "m", value: 2, captured_at: "2026-11-02" }, { metric: "m", value: "1", captured_at: "2026-11-01" });
    expect(await client.getMetrics({ metric: "m" })).toEqual([
      { value: 1, captured_at: "2026-11-01" },
      { value: 2, captured_at: "2026-11-02" },
    ]);
    await client.close();
  });

  it("unwraps list shapes", () => {
    expect(unwrapList([1], "x")).toEqual([1]);
    expect(unwrapList({ x: [2] }, "x")).toEqual([2]);
    expect(unwrapList({ items: [3] }, "x")).toEqual([3]);
    expect(unwrapList(null, "x")).toEqual([]);
  });

  it("treats a refusal error as refused", async () => {
    const { client, fake } = await fakeQuiver();
    fake.failures.set("run_started", "refused: already running");
    expect((await client.runStarted("j", 60, false)).status).toBe("refused");
  });
});

describe("create_decision arguments", () => {
  it("sends skill and { key, label } options the way Quiver Hosted takes them", async () => {
    const { client, fake } = await fakeQuiver();
    await client.createDecision({ type: "pick_one", question: "Which?", options: ["Delivery you can see", "The webhook layer"], idempotency_key: "k1", created_by: "artemis:positioning-memo" });
    const sent = fake.decisions[0];
    expect(sent?.["skill"]).toBe("artemis:positioning-memo");
    expect(sent?.["options"]).toEqual([
      { key: "delivery-you-can-see", label: "Delivery you can see" },
      { key: "the-webhook-layer", label: "The webhook layer" },
    ]);
  });
});
