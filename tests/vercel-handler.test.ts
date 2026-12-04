import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeConfig } from "./helpers.ts";

const loadConfig = vi.hoisted(() => vi.fn());
const runNamedJob = vi.hoisted(() => vi.fn());
const runCarryoutCycle = vi.hoisted(() => vi.fn());
vi.mock("../src/config.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/config.ts")>()), loadConfig }));
vi.mock("../src/runtime.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/runtime.ts")>()), runNamedJob, runCarryoutCycle }));

const { GET } = await import("../src/hosts/vercel/handler.ts");

const SECRET = "s".repeat(64);
const call = (path: string, auth?: string) => GET(new Request(`https://app.test${path}`, auth ? { headers: { authorization: auth } } : {}));

describe("vercel cron handler", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", SECRET);
    loadConfig.mockReset().mockResolvedValue(makeConfig({ host: "vercel" }));
    runNamedJob.mockReset().mockResolvedValue({ status: "done", runId: "run_1" });
    runCarryoutCycle.mockReset().mockResolvedValue({ status: "done" });
  });

  it("runs the job named in the path, and reruns it the same day with ?force=1", async () => {
    const plain = await call("/api/cron/daily-review", `Bearer ${SECRET}`);
    expect(await plain.json()).toEqual({ status: "done", run_id: "run_1", reason: null });
    expect(runNamedJob).toHaveBeenLastCalledWith(expect.anything(), "daily-review", {});
    await call("/api/cron/daily-review?force=1", `Bearer ${SECRET}`);
    expect(runNamedJob).toHaveBeenLastCalledWith(expect.anything(), "daily-review", { force: true });
    await call("/api/cron/daily-review?force=yes", `Bearer ${SECRET}`);
    expect(runNamedJob).toHaveBeenLastCalledWith(expect.anything(), "daily-review", {});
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
