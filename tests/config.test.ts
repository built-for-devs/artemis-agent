import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configCandidates, defineConfig, env, loadConfig, parseConfig, secretsOf } from "../src/config.ts";
import { ConfigError } from "../src/errors.ts";
import { makeConfig } from "./helpers.ts";

const base = {
  quiver: { url: "https://quiver.test/api/mcp", key: "qk_123456" },
  models: { keys: { anthropic: "sk-ant-abcdef" } },
};

describe("config validation", () => {
  it("applies defaults from the spec", () => {
    const c = parseConfig(base);
    expect(c.models.design).toBe("claude-opus-5-5");
    expect(c.models.draft).toBe("claude-sonnet-5-5");
    expect(c.models.judge).toBe("claude-haiku-5-5");
    expect(c.models.spend).toEqual({ perJobUsd: 2, perDayUsd: 20 });
    expect(c.scoring).toEqual({ high: 8, low: 5 });
    expect(c.carryout.everyMinutes).toBe(30);
    expect(c.host).toBe("local");
    expect(c.logs.retentionDays).toBe(30);
  });

  it("requires a key for the chosen provider", () => {
    expect(() => parseConfig({ ...base, models: { provider: "openai", keys: { anthropic: "sk-ant-abcdef" } } })).toThrow(/models.keys/);
  });

  it("rejects low >= high, bad timezones, bad repos and a short hook secret", () => {
    expect(() => parseConfig({ ...base, scoring: { high: 5, low: 6 } })).toThrow(/scoring/);
    expect(() => parseConfig({ ...base, timezone: "Mars/Olympus" })).toThrow(/IANA/);
    expect(() => parseConfig({ ...base, watch: { repos: ["not a repo"] } })).toThrow(/owner\/name/);
    expect(() => parseConfig({ ...base, watch: { deployHookSecret: "short" } })).toThrow(/16 characters/);
    expect(() => parseConfig({ ...base, models: { keys: { anthropic: "k" }, spend: { perJobUsd: 30, perDayUsd: 20 } } })).toThrow(/perJobUsd/);
    expect(() => parseConfig({ ...base, connectors: { linkedinAuthor: "bob" } })).toThrow();
  });

  it("names unset environment variables in the error", () => {
    delete process.env["ARTEMIS_TEST_UNSET_KEY"];
    const key = env("ARTEMIS_TEST_UNSET_KEY");
    expect(key).toBeUndefined();
    try {
      parseConfig({ quiver: { url: "https://q.test/mcp", key }, models: { keys: {} } });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain("ARTEMIS_TEST_UNSET_KEY");
    }
  });

  it("reads set environment variables", () => {
    process.env["ARTEMIS_TEST_SET"] = "value";
    expect(env("ARTEMIS_TEST_SET")).toBe("value");
  });

  it("defineConfig is the identity", () => {
    expect(defineConfig(base)).toBe(base);
  });

  it("collects secrets for the redactor", () => {
    const c = makeConfig({ connectors: { github: "ghp_secret_token_value" } });
    expect(secretsOf(c)).toEqual(expect.arrayContaining(["qk_agent_secret_123", "sk-ant-test-key-0000000000", "ghp_secret_token_value"]));
  });

  it("loads an explicit config file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-config-"));
    const file = join(dir, "artemis.config.mjs");
    writeFileSync(file, `export default ${JSON.stringify(base)};`);
    const c = await loadConfig(file);
    expect(c.quiver.key).toBe("qk_123456");
    expect(configCandidates(file)[0]).toBe(file);
  });

  it("rejects a config file without a default export", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-config-"));
    const file = join(dir, "bad.mjs");
    writeFileSync(file, "export const x = 1;");
    await expect(loadConfig(file)).rejects.toThrow(/default export/);
  });
});
