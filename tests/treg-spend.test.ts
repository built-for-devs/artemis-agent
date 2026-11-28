import { describe, expect, it, vi } from "vitest";
import { TREG_DEFAULT_MAX_COST_USD, TregClient, TREG_PATHS, tregPriceUsd } from "../src/adapters/treg/index.ts";
import { SpendCapError } from "../src/errors.ts";
import { Gateway } from "../src/gateway/index.ts";
import { buildRegistry } from "../src/runner/tools.ts";
import { loadSkill } from "../src/skills/loader.ts";
import { fakeQuiver, makeConfig, PLUGIN } from "./helpers.ts";

describe("Treg call cost", () => {
  it("reads X-Treg-Cost-Micro and sends a per-call ceiling", async () => {
    const seen: Record<string, string>[] = [];
    const treg = new TregClient({
      token: "t",
      fetch: async (_u, init) => {
        seen.push(init?.headers as Record<string, string>);
        return Response.json({}, { headers: { "x-treg-cost-micro": "6000" } });
      },
    });
    const res = await treg.call(TREG_PATHS.googleOrganic, { body: [{}], maxCostUsd: 0.02 });
    expect(res.costUsd).toBeCloseTo(0.006);
    expect(seen[0]!["X-Treg-Route-Max-Cost"]).toBe("0.02");
  });

  it("falls back to the catalog price for a written-in path, and to the ceiling for any other", () => {
    expect(tregPriceUsd(TREG_PATHS.googleOrganic, null, 0.05)).toBeGreaterThan(0);
    expect(tregPriceUsd("posthog/api/x", null, 0.05)).toBe(0.05);
    expect(tregPriceUsd("posthog/api/x", "1500", 0.05)).toBeCloseTo(0.0015);
    expect(TREG_DEFAULT_MAX_COST_USD).toBeGreaterThan(0);
  });
});

describe("treg_call counts toward the spend caps", () => {
  async function setup(perJobUsd: number, costMicro: string) {
    const { client } = await fakeQuiver();
    const skill = await loadSkill("demo-report", PLUGIN);
    const config = makeConfig({ treg: { token: "tt_123" }, models: { keys: { anthropic: "sk-ant-test-key-0000000000" }, spend: { perJobUsd, perDayUsd: 20 } } });
    const gateway = new Gateway({ config });
    const fetch = vi.fn(async () => Response.json({ ok: true }, { headers: { "x-treg-cost-micro": costMicro } }));
    const reg = await buildRegistry({ scopes: ["quiver.read", "treg.read"], quiver: client, skill, config, plugin: PLUGIN, fetch, spend: gateway });
    return { reg, gateway, fetch };
  }
  const call = { id: "1", name: "treg_call", input: { path: "dataforseo/serp/google/organic/live/advanced", body: [{}] } };

  it("adds each call's cost to the run's spend", async () => {
    const { reg, gateway } = await setup(2, "6000");
    expect((await reg.execute(call)).isError).toBe(false);
    expect(gateway.costUsd).toBeCloseTo(0.006);
  });

  it("fails the run when a call crosses the cap, and makes no call once it is reached", async () => {
    const { reg, gateway, fetch } = await setup(0.01, "9000");
    await reg.execute(call);
    await expect(reg.execute(call)).rejects.toBeInstanceOf(SpendCapError);
    expect(gateway.costUsd).toBeCloseTo(0.018);
    await expect(reg.execute(call)).rejects.toBeInstanceOf(SpendCapError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
