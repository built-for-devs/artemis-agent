import { describe, expect, it, vi } from "vitest";
import { defineJob } from "../src/job.ts";
import { RateLimitError } from "../src/errors.ts";
import { Gateway } from "../src/gateway/index.ts";
import type { Message } from "../src/gateway/types.ts";
import { runJob } from "../src/runner/index.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { factoryFor, fakeQuiver, finish, fixedNow, judge, makeConfig, ScriptedAdapter, text } from "./helpers.ts";

const msg: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
const limited = () => {
  throw new RateLimitError("anthropic", undefined);
};

describe("gateway 429s", () => {
  it("backs off 1 then 5 minutes and recovers", async () => {
    const sleep = vi.fn(async () => undefined);
    const gw = new Gateway({ config: makeConfig(), sleep, adapterFactory: factoryFor(new ScriptedAdapter([limited, limited, text("ok")] as never)) });
    expect((await gw.complete({ tier: "draft", system: "s", messages: msg })).text).toBe("ok");
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([60_000, 300_000]);
  });

  it("gives up after the second wait, and a run turns that into a decision", async () => {
    const { fake, client } = await fakeQuiver();
    const job = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec: 600, hosted: true });
    const adapter = new ScriptedAdapter([], limited as never);
    const out = await runJob({ job }, { config: makeConfig(), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: fixedNow(), env: {}, sleep: async () => undefined });
    expect(out.status).toBe("failed");
    expect(adapter.requests).toHaveLength(3);
    expect(fake.decisions[0]).toMatchObject({ type: "pick_one", reason: expect.stringMatching(/rate limited/), summary: expect.stringMatching(/rate limit/) });
  });

  it("does not wait past its deadline", async () => {
    const sleep = vi.fn(async () => undefined);
    const gw = new Gateway({ config: makeConfig(), sleep, deadline: Date.now() + 30_000, adapterFactory: factoryFor(new ScriptedAdapter([limited] as never)) });
    await expect(gw.complete({ tier: "draft", system: "s", messages: msg })).rejects.toThrow(/rate limited/);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("Quiver client 429s", () => {
  it("retries a rate-limited call after 1 and 5 minutes, then fails", async () => {
    const sleep = vi.fn(async () => undefined);
    const { fake, client } = await fakeQuiver({ sleep });
    fake.transient.set("get_context", { message: "429 Too Many Requests", times: 2 });
    expect((await client.getContext())["productCategory"]).toBeTruthy();
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([60_000, 300_000]);
    fake.transient.set("get_context", { message: "rate limit exceeded", times: 3 });
    await expect(client.getContext()).rejects.toThrow(/quiver still rate limited/);
  });

  it("a run that Quiver keeps rate limiting fails with a decision", async () => {
    const { fake, client } = await fakeQuiver({ sleep: async () => undefined });
    const job = defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec: 60, hosted: true });
    fake.transient.set("get_context", { message: "429 Too Many Requests", times: 3 });
    const out = await runJob({ job }, { config: makeConfig(), quiver: client, adapterFactory: factoryFor(new ScriptedAdapter([finish({ output: "x" }), judge([5, 5]), text("ok")])), sink: new MemorySink(), now: fixedNow(), env: {} });
    expect(out.status).toBe("failed");
    expect(fake.decisions).toHaveLength(1);
    expect(fake.decisions[0]).toMatchObject({ type: "pick_one", reason: expect.stringMatching(/rate limited/), summary: expect.stringMatching(/rate limit/) });
  });
});
