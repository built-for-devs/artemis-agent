import { describe, expect, it, vi } from "vitest";
import { outboundSource, runCarryout } from "../src/carryout/index.ts";
import { Outbound } from "../src/connectors/index.ts";
import { SpendCapError } from "../src/errors.ts";
import { sealPayload } from "../src/runner/outbound.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { fakeQuiver, fixedNow, makeConfig } from "./helpers.ts";

const CONNECTORS = { linkedin: "li_token_123456", linkedinAuthor: "urn:li:organization:42", x: "x_token_123456", email: "re_123456789012345678", emailFrom: "team@relaywire.dev", github: "ghp_123456789012345678901234" };

function outboundWith(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return new Outbound({ config: makeConfig({ connectors: CONNECTORS }), fetch: async (url, init) => handler(String(url), init) });
}

async function answeredPosts(n: number, connector: "x" | "linkedin" = "x") {
  const q = await fakeQuiver({ now: fixedNow() });
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const id = await q.client.createDecision({ type: "yes_no", question: `Post ${i}?`, idempotency_key: `k${i}`, created_by: "artemis:social", action: { skill: "social", params: sealPayload({ connector, op: "post", text: `post ${i}` }) } });
    q.fake.answer(id, { choice: "yes" }, `2026-11-27T09:0${i}:00Z`);
    ids.push(id);
  }
  return { ...q, ids };
}

const xOk = () => Response.json({ data: { id: "1" } }, { status: 201 });

describe("carry-out deadline", () => {
  it("stops picking up decisions whose worst case does not fit before the deadline and leaves them answered", async () => {
    const { fake, client, ids } = await answeredPosts(3);
    let t = Date.parse("2026-11-27T10:00:00Z");
    const now = () => new Date(t);
    const posted: string[] = [];
    const outbound = outboundWith((_u, init) => {
      posted.push(JSON.parse(String(init?.body)).text);
      t += 60_000; // each post takes a minute
      return xOk();
    });
    // Room for exactly one item at 30 s per call: four calls plus three completion attempts.
    const summary = await runCarryout({ quiver: client, outbound, rerunSkill: async () => ({}), sleep: async () => undefined, now, deadline: new Date(t + 260_000), callTimeoutMs: 30_000 });
    expect(posted).toEqual(["post 0"]);
    expect(summary.done).toEqual([ids[0]]);
    expect(summary.left).toEqual([ids[1], ids[2]]);
    expect(fake.decisions.filter((d) => d.status === "answered").map((d) => d.id)).toEqual([ids[1], ids[2]]);
  });

  it("does not wait out a rate-limit backoff that would cross the deadline", async () => {
    const { fake, client, ids } = await answeredPosts(1);
    const sleep = vi.fn(async () => undefined);
    const outbound = outboundWith(() => new Response("slow down", { status: 429 }));
    const t = Date.parse("2026-11-27T10:00:00Z");
    const summary = await runCarryout({ quiver: client, outbound, rerunSkill: async () => ({}), sleep, now: () => new Date(t), deadline: new Date(t + 260_000), callTimeoutMs: 30_000 });
    expect(sleep).not.toHaveBeenCalled();
    expect(summary.deferred.map((x) => x.id)).toEqual(ids);
    expect(fake.decisions[0]!.status).toBe("answered");
  });
});

describe("carry-out idempotency", () => {
  it("sends email with Idempotency-Key decision:<id>", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const id = await client.createDecision({ type: "yes_no", question: "Send?", idempotency_key: "e", created_by: "artemis:x", action: { skill: "s", params: sealPayload({ connector: "email", op: "send", to: ["a@b.dev"], subject: "Hi", text: "Hi" }) } });
    fake.answer(id, { choice: "yes" });
    const headers: Record<string, string>[] = [];
    const outbound = outboundWith((_u, init) => {
      headers.push(init?.headers as Record<string, string>);
      return Response.json({ id: "em_1" });
    });
    await runCarryout({ quiver: client, outbound, rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(headers[0]!["Idempotency-Key"]).toBe(`decision:${id}`);
  });

  it("skips a post when get_decision shows it was already carried out", async () => {
    const { fake, client, ids } = await answeredPosts(1);
    const row = fake.decisions[0]!;
    fake.tools["get_decision"] = { description: "Get one decision.", handler: () => ({ ...row, status: "done", result_url: "https://x.com/i/web/status/9" }) };
    const fetch = vi.fn(xOk);
    const summary = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(fetch).not.toHaveBeenCalled();
    expect(summary.done).toEqual(ids);
  });

});

describe("carry-out completion after a connector success", () => {
  it("retries only complete_decision, at 1 and 5 minutes, and never re-runs the connector", async () => {
    const { fake, client, ids } = await answeredPosts(1);
    fake.transient.set("complete_decision", { message: "database busy", times: 2 });
    const fetch = vi.fn(xOk);
    const sleep = vi.fn(async () => undefined);
    const sink = new MemorySink();
    const log = new RunLog({ sink, runId: "r1", job: "carryout", redact: (s) => s });
    const summary = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep, now: fixedNow(), log });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([60_000, 300_000]);
    expect(fake.decisions[0]!.status).toBe("done");
    expect(fake.decisions[0]!["result_url"]).toBe("https://x.com/i/web/status/1");
    expect(summary.done).toEqual(ids);
    const events = sink.lines.map((l) => JSON.parse(l) as { event: string });
    expect(events.findIndex((e) => e.event === "carryout.result")).toBeGreaterThan(-1);
  });

  it("keeps the result when completion keeps failing, and a later cycle completes it without posting again", async () => {
    const { fake, client, ids } = await answeredPosts(1);
    fake.transient.set("complete_decision", { message: "database busy", times: 3 });
    const fetch = vi.fn(xOk);
    const results = new Map();
    const first = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow(), results });
    expect(first.unrecorded).toEqual(ids);
    expect(first.failed).toEqual([]);
    expect(fake.decisions[0]!.status).toBe("answered");
    const second = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow(), results });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(second.done).toEqual(ids);
    expect(fake.decisions[0]!.status).toBe("done");
  });
});

describe("carry-out outbound markers in Quiver run state", () => {
  it("marks the result in run state right after posting, before complete_decision", async () => {
    const { fake, client, ids } = await answeredPosts(1);
    await runCarryout({ quiver: client, outbound: outboundWith(xOk), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    const tail = client.calls.slice(client.calls.indexOf("get_decision"));
    expect(tail).toEqual(["get_decision", "last_seen", "mark_seen", "complete_decision"]);
    expect(fake.seen.get(outboundSource(ids[0]!))).toEqual([`decision:${ids[0]}:https://x.com/i/web/status/1`]);
  });

  it("a fresh carry-out instance with the marker present does not post, and completes with the recorded result", async () => {
    const { fake, client, ids } = await answeredPosts(1);
    fake.seen.set(outboundSource(ids[0]!), [`decision:${ids[0]}:https://x.com/i/web/status/77`]);
    const fetch = vi.fn(xOk);
    const summary = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow(), results: new Map() });
    expect(fetch).not.toHaveBeenCalled();
    expect(summary.done).toEqual(ids);
    expect(fake.decisions[0]!["result_url"]).toBe("https://x.com/i/web/status/77");
  });

  it("retries mark_seen with the completion backoff, and still completes when it cannot be written", async () => {
    const { fake, client, ids } = await answeredPosts(1);
    fake.transient.set("mark_seen", { message: "database busy", times: 3 });
    const sleep = vi.fn(async () => undefined);
    const sink = new MemorySink();
    const log = new RunLog({ sink, runId: "r1", job: "carryout", redact: (s) => s });
    const summary = await runCarryout({ quiver: client, outbound: outboundWith(xOk), rerunSkill: async () => ({}), sleep, now: fixedNow(), log });
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([60_000, 300_000]);
    expect(summary.done).toEqual(ids);
    expect(fake.decisions[0]!.status).toBe("done");
    expect(sink.records().some((r) => r["event"] === "carryout.marker_unwritten")).toBe(true);
  });
});

describe("carry-out spend cap", () => {
  it("stops the cycle, leaves the rest answered and raises one decision per day", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const ids: string[] = [];
    for (const i of [0, 1, 2]) {
      const id = await client.createDecision({ type: "answer", question: `Q${i}?`, idempotency_key: `k${i}`, created_by: "artemis:content-draft", action: { skill: "content-draft", params: {} } });
      fake.answer(id, { text: "go" }, `2026-11-27T09:0${i}:00Z`);
      ids.push(id);
    }
    const rerunSkill = vi.fn(async () => {
      throw Object.assign(new Error("step failed"), { original: new SpendCapError("day", 20, 20.5) });
    });
    for (let cycle = 0; cycle < 2; cycle += 1) {
      const summary = await runCarryout({ quiver: client, outbound: outboundWith(xOk), rerunSkill, sleep: async () => undefined, now: fixedNow() });
      expect(summary.left).toEqual(ids);
      expect(summary.stopped).toMatch(/spend cap/);
    }
    expect(rerunSkill).toHaveBeenCalledTimes(2);
    expect(ids.every((id) => fake.decisions.find((d) => d.id === id)!.status === "answered")).toBe(true);
    const capDecisions = fake.decisions.filter((d) => String(d.idempotency_key).startsWith("carryout:spend-cap:"));
    expect(capDecisions).toHaveLength(1);
    expect(capDecisions[0]!.idempotency_key).toBe("carryout:spend-cap:2026-11-27");
  });
});

describe("a rerun that hits the spend cap", () => {
  it("leaves the other reruns but does not block the short items: an approved post is still delivered", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const post = await client.createDecision({ type: "yes_no", question: "Post?", idempotency_key: "p", created_by: "artemis:social", action: { skill: "social", params: sealPayload({ connector: "x", op: "post", text: "hello" }) } });
    fake.answer(post, { choice: "yes" }, "2026-11-27T08:00:00Z");
    const ack = await client.createDecision({ type: "yes_no", question: "Noted?", idempotency_key: "a", created_by: "artemis:x", action: { skill: "artemis:acknowledge", params: {} } });
    fake.answer(ack, { choice: "yes" }, "2026-11-27T08:30:00Z");
    const reruns: string[] = [];
    for (const i of [0, 1]) {
      const id = await client.createDecision({ type: "answer", question: `Q${i}?`, idempotency_key: `r${i}`, created_by: "artemis:content-draft", action: { skill: "content-draft", params: {} } });
      fake.answer(id, { text: "go" }, `2026-11-27T09:0${i}:00Z`);
      reruns.push(id);
    }
    const rerunSkill = vi.fn(async () => {
      throw Object.assign(new Error("step failed"), { original: new SpendCapError("day", 20, 20.5) });
    });
    const summary = await runCarryout({ quiver: client, outbound: outboundWith(xOk), rerunSkill, sleep: async () => undefined, now: fixedNow() });
    expect(rerunSkill).toHaveBeenCalledTimes(1);
    expect(summary.stopped).toMatch(/spend cap/);
    expect(summary.left).toEqual(reruns);
    expect(summary.done).toContain(post);
    expect(summary.declined).toContain(ack);
    expect(fake.decisions.find((d) => d.id === post)!.status).toBe("done");
    expect(reruns.every((id) => fake.decisions.find((d) => d.id === id)!.status === "answered")).toBe(true);
    expect(fake.decisions.filter((d) => String(d.idempotency_key).startsWith("carryout:spend-cap:"))).toHaveLength(1);
  });
});

describe("carry-out connector auth failures", () => {
  it("raises one decision naming the service, pauses carryout-<connector>, and skips it until resumed", async () => {
    const { fake, client, ids } = await answeredPosts(2);
    const fetch = vi.fn(() => new Response("bad token", { status: 401 }));
    const first = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(first.failed).toEqual([]);
    expect(first.deferred.map((x) => x.id)).toEqual(ids);
    expect(fake.paused.get("carryout-x")).toBe("auth x");
    const raised = fake.decisions.filter((d) => d.type === "answer");
    expect(raised).toHaveLength(1);
    expect(String(raised[0]!["question"])).toMatch(/\bx\b/);
    expect(raised[0]!["action"]).toMatchObject({ skill: "artemis:resume-job", params: { job: "carryout-x" } });
    expect(ids.every((id) => fake.decisions.find((d) => d.id === id)!.status === "answered")).toBe(true);

    const second = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(second.deferred.map((x) => x.id)).toEqual(ids);
    expect(fake.decisions.filter((d) => d.type === "answer")).toHaveLength(1);

    fake.paused.delete("carryout-x");
    const third = await runCarryout({ quiver: client, outbound: outboundWith(xOk), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(third.done).toEqual(ids);
  });
});
