// The cron handler's retry path with the real retryReplay against the fake Quiver, and a
// waitUntil that runs the job only after the response, as Vercel does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeQuiver, fixedNow, makeConfig } from "./helpers.ts";

const loadConfig = vi.hoisted(() => vi.fn());
const runNamedJob = vi.hoisted(() => vi.fn());
const connectQuiver = vi.hoisted(() => vi.fn());
vi.mock("../src/config.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/config.ts")>()), loadConfig }));
// Only the job run and the connection are replaced; retryReplay is the real one.
vi.mock("../src/runtime.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/runtime.ts")>()), runNamedJob, connectQuiver }));

const { GET } = await import("../src/hosts/vercel/handler.ts");

const SECRET = "s".repeat(64);
const CONTEXT = Symbol.for("@vercel/request-context");
const call = (path: string) => GET(new Request(`https://app.test${path}`, { headers: { authorization: `Bearer ${SECRET}` } }));

describe("dispatched retry, real replay", () => {
  let after: (() => Promise<unknown>)[];
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", SECRET);
    loadConfig.mockReset().mockResolvedValue(makeConfig({ host: "vercel" }));
    runNamedJob.mockReset();
    after = [];
    // Vercel's waitUntil: the promise is only awaited once the response has gone.
    (globalThis as unknown as Record<symbol, unknown>)[CONTEXT] = { get: () => ({ waitUntil: (p: Promise<unknown>) => void after.push(() => p) }) };
  });
  afterEach(() => {
    delete (globalThis as unknown as Record<symbol, unknown>)[CONTEXT];
    vi.unstubAllEnvs();
  });

  async function retryDecision() {
    const q = await fakeQuiver({ now: fixedNow() });
    q.client.close = async () => undefined;
    connectQuiver.mockResolvedValue(q.client);
    const event = { repo: "acme/app", sha: "abc123", kind: "merge" };
    const id = await q.client.createDecision({ type: "pick_one", question: "change-pipeline failed", options: ["Retry now", "Dismiss"], idempotency_key: "rf-1", created_by: "artemis:demo-post", action: { skill: "artemis:run-failure", params: { job: "change-pipeline", inputs: { event }, audience: "devs" } } });
    return { ...q, id, event };
  }

  it("answers 202 before the job runs, then runs it with the decision's event; a failure after the 202 is logged, not thrown", async () => {
    const { id, event } = await retryDecision();
    let started = false;
    runNamedJob.mockImplementation(async () => {
      started = true;
      throw new Error("model provider down");
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const res = await call(`/api/cron/change-pipeline?force=1&retry=${id}`);
      expect(res.status).toBe(202);
      expect(started).toBe(true); // the promise was created, but nothing awaited it before the answer
      expect(after).toHaveLength(1);
      await after[0]!();
      expect(runNamedJob).toHaveBeenCalledWith(expect.anything(), "change-pipeline", { force: true, inputs: { event }, audience: "devs" }, { invocationStartedAt: expect.any(Number) });
      expect(stderr.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"event":"retry.failed"') && l.includes("model provider down"))).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  it("a dispatched retry counts its limit from the handler's entry, before the config loads and Quiver connects", async () => {
    let connectedAt = 0;
    loadConfig.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return makeConfig({ host: "vercel" });
    });
    const q = await fakeQuiver({ now: fixedNow() });
    q.client.close = async () => undefined;
    connectQuiver.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      connectedAt = Date.now();
      return q.client;
    });
    await q.client.createDecision({ type: "pick_one", question: "q", options: ["Retry now", "Dismiss"], idempotency_key: "rf-2", created_by: "artemis:demo-post", action: { skill: "artemis:run-failure", params: { job: "change-pipeline" } } });
    const ids = q.fake.decisions.map((d) => d.id);
    runNamedJob.mockResolvedValue({ status: "done" });
    const res = await call(`/api/cron/change-pipeline?force=1&retry=${ids[0]}`);
    expect(res.status).toBe(202);
    await after[0]!();
    const start = (runNamedJob.mock.calls.at(-1)![3] as { invocationStartedAt: number }).invocationStartedAt;
    expect(start).toBeLessThanOrEqual(connectedAt - 50);
  });

  it("refuses with 409 when run_started would: a paused job, or a live lock", async () => {
    const { fake, client, id } = await retryDecision();
    fake.paused.set("change-pipeline", "paused by a person");
    const paused = await call(`/api/cron/change-pipeline?force=1&retry=${id}`);
    expect(paused.status).toBe(409);
    expect(await paused.json()).toEqual({ status: "refused", reason: "paused" });
    fake.paused.clear();
    // A run that holds the lock (fake clock is in the past, so its lock runs far ahead of now).
    const lock = await client.runStarted("change-pipeline", 600, true);
    expect(lock.status).toBe("started");
    fake.runs.at(-1)!.lock_until = new Date(Date.now() + 600_000).toISOString();
    const locked = await call(`/api/cron/change-pipeline?force=1&retry=${id}`);
    expect(locked.status).toBe(409);
    expect(await locked.json()).toEqual({ status: "refused", reason: "locked" });
    expect(runNamedJob).not.toHaveBeenCalled();
  });

  it("answers 503 without waitUntil, before running anything", async () => {
    const { id } = await retryDecision();
    delete (globalThis as unknown as Record<symbol, unknown>)[CONTEXT];
    const res = await call(`/api/cron/change-pipeline?force=1&retry=${id}`);
    expect(res.status).toBe(503);
    expect(runNamedJob).not.toHaveBeenCalled();
  });
});
