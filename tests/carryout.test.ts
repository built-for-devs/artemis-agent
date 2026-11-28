import { describe, expect, it, vi } from "vitest";
import { BACKOFF_MS, RateLimitStop, withBackoff } from "../src/carryout/backoff.ts";
import { runCarryout, waitNote } from "../src/carryout/index.ts";
import { chosenOption, isYes, planFor, RESUME_SKILL } from "../src/carryout/route.ts";
import { Outbound } from "../src/connectors/index.ts";
import { requestJson } from "../src/connectors/http.ts";
import { AuthError, RateLimitError } from "../src/errors.ts";
import type { Decision } from "../src/quiver/client.ts";
import { sealPayload } from "../src/runner/outbound.ts";
import { fakeQuiver, fixedNow, makeConfig } from "./helpers.ts";

const d = (over: Partial<Decision>): Decision => ({ id: "d1", type: "yes_no", question: "Post it?", status: "answered", ...over }) as Decision;

describe("carry-out routing", () => {
  it("routes every answer type", () => {
    const post = { skill: "social-publish", params: sealPayload({ connector: "linkedin", op: "post", text: "Hello" }) };
    expect(planFor(d({ answer: { choice: "yes" }, action: post })).kind).toBe("outbound");
    expect(planFor(d({ answer: { choice: "no" }, action: post })).kind).toBe("complete_no");
    expect(planFor(d({ answer: { choice: true }, action: { skill: "content-draft", params: { slot: 3 } } }))).toEqual({
      kind: "rerun",
      skill: "content-draft",
      inputs: { slot: 3, decision_id: "d1", artifact_id: null, approved: true },
    });
    expect(planFor(d({ type: "pick_one", answer: { choice: "Option B" }, action: { skill: "artemis:positioning-memo", params: {} } }))).toMatchObject({
      kind: "rerun",
      skill: "positioning-memo",
      inputs: { chosen: "Option B" },
    });
    expect(planFor(d({ type: "answer", answer: { text: "Use the Q3 numbers" }, created_by: "artemis:weekly-report" }))).toMatchObject({
      kind: "rerun",
      skill: "weekly-report",
      inputs: { answer: "Use the Q3 numbers" },
    });
    expect(planFor(d({ type: "yes_with_changes", answer: { note: "Shorter intro" }, action: { skill: "content-draft", params: { artifact_id: "a1" } } }))).toMatchObject({
      kind: "rerun",
      inputs: { changes: "Shorter intro", artifact_id: "a1" },
    });
    expect(planFor(d({ type: "answer", answer: { text: "fixed" }, action: { skill: RESUME_SKILL, params: { job: "weekly-report" } } }))).toEqual({ kind: "resume_job", job: "weekly-report" });
    expect(planFor(d({ answer: { choice: "no" }, action: { skill: RESUME_SKILL, params: { job: "x" } } })).kind).toBe("complete_no");
    expect(planFor(d({ answer: { choice: "yes" }, action: { skill: "social-publish", params: { connector: "linkedin", op: "post" } } })).kind).toBe("invalid");
    expect(planFor(d({ answer: { choice: "yes" }, action: null, created_by: null })).kind).toBe("invalid");
    expect(planFor(d({ type: "answer", answer: { text: "x" }, action: { skill: RESUME_SKILL, params: {} } })).kind).toBe("invalid");
    expect(isYes({ choice: "Approve" })).toBe(true);
    expect(isYes(undefined)).toBe(false);
  });

  it("adds a note when a decision waited more than 24 hours", () => {
    const now = new Date("2026-11-27T10:00:00Z");
    expect(waitNote(d({ answered_at: "2026-11-25T08:00:00Z" }), now)).toMatch(/^Carried out 50h after it was answered/);
    expect(waitNote(d({ answered_at: "2026-11-27T08:00:00Z" }), now)).toBeUndefined();
    expect(waitNote(d({}), now)).toBeUndefined();
  });
});

describe("carry-out backoff", () => {
  it("waits one minute, then five, then stops", async () => {
    const sleep = vi.fn(async () => undefined);
    const fn = vi.fn(async () => {
      throw new RateLimitError("x");
    });
    await expect(withBackoff(fn, { sleep })).rejects.toBeInstanceOf(RateLimitStop);
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([...BACKOFF_MS]);
    expect(BACKOFF_MS).toEqual([60_000, 300_000]);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("returns once the provider recovers and rethrows other errors", async () => {
    let n = 0;
    const res = await withBackoff(
      async () => {
        n += 1;
        if (n === 1) throw new RateLimitError("x");
        return "ok";
      },
      { sleep: async () => undefined },
    );
    expect(res).toBe("ok");
    await expect(withBackoff(async () => Promise.reject(new Error("boom")), { sleep: async () => undefined })).rejects.toThrow("boom");
  });
});

function outboundWith(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const config = makeConfig({
    connectors: { linkedin: "li_token_123456", linkedinAuthor: "urn:li:organization:42", x: "x_token_123456", email: "re_123456789012345678", emailFrom: "team@relaywire.dev", github: "ghp_123456789012345678901234" },
  });
  return new Outbound({ config, fetch: async (url, init) => handler(String(url), init) });
}

describe("carry-out cycle", () => {
  it("runs decisions one at a time in answer order and completes each", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const ids: string[] = [];
    for (const [i, text] of ["first", "second"].entries()) {
      const id = await client.createDecision({ type: "yes_no", question: `Post ${text}?`, idempotency_key: `k${i}`, created_by: "artemis:social-pipeline", action: { skill: "social-publish", params: sealPayload({ connector: "x", op: "post", text }) } });
      ids.push(id);
    }
    fake.answer(ids[1]!, { choice: "yes" }, "2026-11-27T09:00:00Z");
    fake.answer(ids[0]!, { choice: "yes" }, "2026-11-27T09:30:00Z");
    const order: string[] = [];
    const outbound = outboundWith(async (_url, init) => {
      order.push(JSON.parse(String(init?.body)).text);
      return new Response(JSON.stringify({ data: { id: String(order.length) } }), { status: 201, headers: { "content-type": "application/json" } });
    });
    const summary = await runCarryout({ quiver: client, outbound, rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(order).toEqual(["second", "first"]);
    expect(summary.done).toEqual([ids[1], ids[0]]);
    expect(fake.decisions.every((x) => x.status === "done" && String(x["result_url"]).startsWith("https://x.com/"))).toBe(true);
  });

  it("on repeated 429 stops that connector and leaves the rest answered", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const mk = async (connector: string, i: number) => {
      const params = connector === "email" ? { connector, op: "send", to: ["a@b.dev"], subject: "Hi", html: "<p>Hi</p>" } : { connector, op: "post", text: `post ${i}` };
      const id = await client.createDecision({ type: "yes_no", question: "Go?", idempotency_key: `k${i}`, created_by: "artemis:x", action: { skill: "publish", params: sealPayload(params) } });
      fake.answer(id, { choice: "yes" }, `2026-11-27T09:0${i}:00Z`);
      return id;
    };
    const li1 = await mk("linkedin", 1);
    const li2 = await mk("linkedin", 2);
    const mail = await mk("email", 3);
    const sleeps: number[] = [];
    const outbound = outboundWith(async (url) => {
      if (url.includes("linkedin")) return new Response("slow down", { status: 429 });
      return new Response(JSON.stringify({ id: "em_1" }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const summary = await runCarryout({ quiver: client, outbound, rerunSkill: async () => ({}), sleep: async (ms) => void sleeps.push(ms), now: fixedNow() });
    expect(sleeps).toEqual([60_000, 300_000]);
    expect(summary.deferred.map((x) => x.id)).toEqual([li1, li2]);
    expect(fake.decisions.find((x) => x.id === li1)!.status).toBe("answered");
    expect(fake.decisions.find((x) => x.id === li2)!.status).toBe("answered");
    expect(fake.decisions.find((x) => x.id === mail)!.status).toBe("done");
  });

  it("respects the per-connector ceiling counted from completed decisions", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    for (let i = 0; i < 2; i += 1) {
      fake.decisions.push({ id: `old${i}`, type: "yes_no", status: "done", action: { skill: "s", params: { connector: "linkedin" } }, result_url: "https://linkedin.com/x", completed_at: "2026-11-27T09:30:00Z" });
    }
    const id = await client.createDecision({ type: "yes_no", question: "Go?", idempotency_key: "k", created_by: "artemis:x", action: { skill: "s", params: sealPayload({ connector: "linkedin", op: "post", text: "hi" }) } });
    fake.answer(id, { choice: "yes" });
    const fetch = vi.fn();
    const summary = await runCarryout({ quiver: client, outbound: outboundWith(fetch), rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(fetch).not.toHaveBeenCalled();
    expect(summary.deferred[0]?.reason).toMatch(/ceiling of 2 posts per 60 min/);
  });

  it("completes no, resumes jobs, reruns skills and turns failures into answer decisions", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const no = await client.createDecision({ type: "yes_no", question: "Send?", idempotency_key: "a", created_by: "artemis:x", action: { skill: "s", params: sealPayload({ connector: "email", op: "send", to: ["a@b.dev"], subject: "s" }) } });
    const resume = await client.createDecision({ type: "answer", question: "Fixed?", idempotency_key: "b", created_by: "artemis:x", action: { skill: RESUME_SKILL, params: { job: "weekly-report" } } });
    const rerun = await client.createDecision({ type: "yes_with_changes", question: "Edit?", idempotency_key: "c", created_by: "artemis:content-draft", action: { skill: "content-draft", params: {} } });
    const broken = await client.createDecision({ type: "pick_one", question: "Which?", options: ["A", "B"], idempotency_key: "d", created_by: "artemis:positioning-memo", action: { skill: "positioning-memo", params: {} } });
    const late = await client.createDecision({ type: "yes_no", question: "Late?", idempotency_key: "e", created_by: "artemis:x", action: { skill: "s", params: sealPayload({ connector: "github", op: "pull_request", repo: "o/r", title: "t", body: "", files: [{ path: "a.md", content: "x" }] }) } });
    fake.paused.set("weekly-report", "auth treg");
    fake.answer(no, { choice: "no" }, "2026-11-27T08:00:00Z");
    fake.answer(resume, { text: "rotated" }, "2026-11-27T08:01:00Z");
    fake.answer(rerun, { note: "Shorter" }, "2026-11-27T08:02:00Z");
    fake.answer(broken, { choice: "B" }, "2026-11-27T08:03:00Z");
    fake.answer(late, { choice: "yes" }, "2026-11-25T08:00:00Z");
    const rerunSkill = vi.fn(async (skill: string) => {
      if (skill === "positioning-memo") throw new Error("model refused");
      return { resultUrl: "https://quiver.test/a/9" };
    });
    const outbound = outboundWith(async (url, init) => {
      if (url.endsWith("/repos/o/r")) return Response.json({ default_branch: "main" });
      if (url.includes("/pulls?")) return Response.json([]);
      if (url.includes("/git/ref/heads/artemis/")) return new Response("{}", { status: 404 });
      if (url.includes("/git/ref/heads/main")) return Response.json({ object: { sha: "base" } });
      if (url.includes("/contents/") && (!init?.method || init.method === "GET")) return new Response("{}", { status: 404 });
      if (url.endsWith("/pulls")) return Response.json({ html_url: "https://github.com/o/r/pull/7", number: 7 }, { status: 201 });
      return Response.json({}, { status: 201 });
    });
    const summary = await runCarryout({ quiver: client, outbound, rerunSkill, sleep: async () => undefined, now: fixedNow() });
    expect(summary.declined).toEqual([no]);
    expect(fake.paused.has("weekly-report")).toBe(false);
    expect(rerunSkill).toHaveBeenCalledWith("content-draft", expect.objectContaining({ changes: "Shorter" }), expect.anything());
    expect(fake.decisions.find((x) => x.id === rerun)!["result_url"]).toBe("https://quiver.test/a/9");
    expect(fake.decisions.find((x) => x.id === broken)!.status).toBe("failed");
    expect(summary.newDecisions).toHaveLength(1);
    expect(fake.decisions.find((x) => x.id === summary.newDecisions[0])!["type"]).toBe("answer");
    const lateRow = fake.decisions.find((x) => x.id === late)!;
    expect(lateRow["result_url"]).toBe("https://github.com/o/r/pull/7");
    expect(String(lateRow["note"])).toMatch(/Carried out 50h after/);
  });

  it("names the service in an auth error", () => {
    expect(new AuthError("x", 401).message).toBe("auth x (401)");
  });

  it("fails a decision whose connector is not configured", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const id = await client.createDecision({ type: "yes_no", question: "Go?", idempotency_key: "k", created_by: "artemis:x", action: { skill: "s", params: sealPayload({ connector: "x", op: "post", text: "t" }) } });
    fake.answer(id, { choice: "yes" });
    const outbound = new Outbound({ config: makeConfig() });
    const summary = await runCarryout({ quiver: client, outbound, rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(summary.failed).toEqual([id]);
    expect(String(fake.decisions.find((x) => x.id === id)!["error"])).toMatch(/not configured/);
  });
});

describe("Quiver Hosted decision shapes", () => {
  it("maps a pick answer's option key back to its label", () => {
    const d = {
      id: "d1",
      type: "pick_one",
      question: "Which positioning?",
      status: "answered",
      skill: "artemis:positioning-memo",
      options: [
        { key: "the-webhook-layer", label: "The webhook layer" },
        { key: "delivery-you-can-see", label: "Delivery you can see" },
      ],
      answer: { choice: "pick", text: "delivery-you-can-see" },
    } as unknown as Decision;
    expect(chosenOption(d)).toBe("Delivery you can see");
    expect(planFor(d)).toMatchObject({ kind: "rerun", skill: "positioning-memo", inputs: { chosen: "Delivery you can see" } });
  });

  it("finds the originating skill from the decision's skill field when the action names none", () => {
    const d = { id: "d2", type: "answer", question: "Q?", status: "answered", skill: "artemis:weekly-report", answer: { choice: "text", text: "skip the paid channel" } } as unknown as Decision;
    expect(planFor(d)).toMatchObject({ kind: "rerun", skill: "weekly-report", inputs: { answer: "skip the paid channel" } });
  });
});

describe("Retry-After", () => {
  it("waits the longer of the schedule and Retry-After", async () => {
    const sleep = vi.fn(async () => undefined);
    let n = 0;
    await withBackoff(
      async () => {
        n += 1;
        if (n === 1) throw new RateLimitError("x", 120);
        if (n === 2) throw new RateLimitError("x", 10);
        return "ok";
      },
      { sleep },
    );
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([120_000, 300_000]);
  });

  it("parses Retry-After as seconds or an HTTP date", async () => {
    const at = (value: string) => requestJson("x", "https://x.test", { fetch: async () => new Response("", { status: 429, headers: { "retry-after": value } }) }).catch((e: RateLimitError) => e.retryAfterSec);
    expect(await at("30")).toBe(30);
    const inTwoMinutes = new Date(Date.now() + 120_000).toUTCString();
    expect(await at(inTwoMinutes)).toBeGreaterThanOrEqual(118);
    expect(await at("soon")).toBeUndefined();
  });
});
