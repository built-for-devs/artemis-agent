import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeConfig } from "./helpers.ts";

const loadConfig = vi.hoisted(() => vi.fn());
const runNamedJob = vi.hoisted(() => vi.fn());
const runCarryoutCycle = vi.hoisted(() => vi.fn());
const retryReplay = vi.hoisted(() => vi.fn());
const connectQuiver = vi.hoisted(() => vi.fn());
vi.mock("../src/config.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/config.ts")>()), loadConfig }));
vi.mock("../src/runtime.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/runtime.ts")>()), runNamedJob, runCarryoutCycle, retryReplay, connectQuiver }));

const { GET } = await import("../src/hosts/vercel/handler.ts");

const SECRET = "s".repeat(64);
const CONTEXT = Symbol.for("@vercel/request-context");
const call = (path: string, auth?: string) => GET(new Request(`https://app.test${path}`, auth ? { headers: { authorization: auth } } : {}));

describe("vercel cron handler", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", SECRET);
    loadConfig.mockReset().mockResolvedValue(makeConfig({ host: "vercel" }));
    runNamedJob.mockReset().mockResolvedValue({ status: "done", runId: "run_1" });
    runCarryoutCycle.mockReset().mockResolvedValue({ status: "done" });
    retryReplay.mockReset().mockResolvedValue({ inputs: { event: { sha: "abc123" } }, audience: "devs" });
    connectQuiver.mockReset().mockResolvedValue({ close: async () => undefined, listJobs: async () => [], listRuns: async () => [] });
    (globalThis as unknown as Record<symbol, unknown>)[CONTEXT] = { get: () => ({ waitUntil: (p: Promise<unknown>) => void p }) };
  });
  afterEach(() => {
    delete (globalThis as unknown as Record<symbol, unknown>)[CONTEXT];
  });

  it("a dispatched retry reads its replay from the decision, answers 202 and runs the job forced", async () => {
    const res = await call("/api/cron/change-pipeline?force=1&retry=dec_7", `Bearer ${SECRET}`);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "accepted", job: "change-pipeline", decision_id: "dec_7" });
    expect(retryReplay).toHaveBeenCalledWith("dec_7", "change-pipeline", expect.anything());
    expect(runNamedJob).toHaveBeenLastCalledWith(expect.anything(), "change-pipeline", { force: true, inputs: { event: { sha: "abc123" } }, audience: "devs" }, { invocationStartedAt: expect.any(Number) });
  });

  it("a retry whose decision isn't a run failure is refused without running anything", async () => {
    retryReplay.mockRejectedValue(new Error("decision dec_8 is not a run-failure decision"));
    const res = await call("/api/cron/change-pipeline?force=1&retry=dec_8", `Bearer ${SECRET}`);
    expect(res.status).toBe(422);
    expect(runNamedJob).not.toHaveBeenCalled();
    expect((await call("/api/cron/change-pipeline?force=1&retry=dec_8")).status).toBe(401);
  });

  it("runs the job named in the path, and reruns it the same day with ?force=1", async () => {
    const plain = await call("/api/cron/daily-review", `Bearer ${SECRET}`);
    expect(await plain.json()).toEqual({ status: "done", run_id: "run_1", reason: null });
    expect(runNamedJob).toHaveBeenLastCalledWith(expect.anything(), "daily-review", {}, { invocationStartedAt: expect.any(Number) });
    await call("/api/cron/daily-review?force=1", `Bearer ${SECRET}`);
    expect(runNamedJob).toHaveBeenLastCalledWith(expect.anything(), "daily-review", { force: true }, { invocationStartedAt: expect.any(Number) });
    await call("/api/cron/daily-review?force=yes", `Bearer ${SECRET}`);
    expect(runNamedJob).toHaveBeenLastCalledWith(expect.anything(), "daily-review", {}, { invocationStartedAt: expect.any(Number) });
  });

  it("takes the invocation's start at entry, before the config loads, and passes it to the job and to carry-out", async () => {
    let configLoadedAt = 0;
    loadConfig.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      configLoadedAt = Date.now();
      return makeConfig({ host: "vercel" });
    });
    await call("/api/cron/daily-review", `Bearer ${SECRET}`);
    const jobStart = (runNamedJob.mock.calls.at(-1)![3] as { invocationStartedAt: number }).invocationStartedAt;
    expect(jobStart).toBeLessThanOrEqual(configLoadedAt - 20);
    await call("/api/cron/carryout", `Bearer ${SECRET}`);
    const cycleStart = (runCarryoutCycle.mock.calls.at(-1)![1] as { invocationStartedAt: number }).invocationStartedAt;
    expect(cycleStart).toBeLessThanOrEqual(configLoadedAt - 20);
  });

  it("refuses ?force=1 without the secret, before anything runs", async () => {
    for (const auth of [undefined, "Bearer wrong", SECRET]) {
      expect((await call("/api/cron/daily-review?force=1", auth)).status).toBe(401);
    }
    expect(runNamedJob).not.toHaveBeenCalled();
    expect(loadConfig).not.toHaveBeenCalled();
  });

  it("runs carry-out for /api/cron/carryout", async () => {
    expect(await (await call("/api/cron/carryout?force=1", `Bearer ${SECRET}`)).json()).toEqual({ status: "done" });
    expect(runNamedJob).not.toHaveBeenCalled();
  });
});
