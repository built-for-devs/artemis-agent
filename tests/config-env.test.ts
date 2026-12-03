import { describe, expect, it } from "vitest";
import { env, parseConfig } from "../src/config.ts";
import { ConfigError } from "../src/errors.ts";
import { feedsPath, relevantUnsetEnv } from "../src/config-env.ts";

const OPTIONAL = ["ARTEMIS_HOST", "ARTEMIS_TIMEZONE", "TREG_TOKEN", "GITHUB_TOKEN", "ARTEMIS_NOTIFY_WEBHOOK", "ARTEMIS_BUG_REPORTS", "ARTEMIS_SPEND_PER_JOB_USD"];

function configError(build: () => unknown): string {
  try {
    parseConfig(build());
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected parseConfig to throw");
}

describe("config error: unset environment variables", () => {
  it("leads with the path lines and names only the variables that feed a failing path", () => {
    for (const name of [...OPTIONAL, "QUIVER_AGENT_KEY"]) delete process.env[name];
    const message = configError(() => {
      for (const name of OPTIONAL) env(name);
      return { quiver: { url: "https://q.test/api/mcp", key: env("QUIVER_AGENT_KEY") ?? "" }, models: { keys: { anthropic: "sk-ant-abcdef" } } };
    });
    const lines = message.split("\n");
    expect(lines[0]).toBe("artemis config is invalid:");
    expect(lines[1]).toMatch(/^- quiver\.key: /);
    expect(lines.at(-1)).toBe("Unset environment variables for these settings: QUIVER_AGENT_KEY");
    for (const name of OPTIONAL) expect(message).not.toContain(name);
  });

  it("matches documented variables by the path they feed", () => {
    expect(feedsPath("ANTHROPIC_API_KEY", ["models", "keys"])).toBe(true);
    expect(feedsPath("OPENAI_API_KEY", ["models", "keys"])).toBe(true);
    expect(feedsPath("ANTHROPIC_API_KEY", ["quiver", "key"])).toBe(false);
    expect(feedsPath("QUIVER_MCP_URL", ["quiver", "key"])).toBe(false);
    expect(feedsPath("DEPLOY_HOOK_SECRET", ["watch", "deployHookSecret"])).toBe(true);
  });

  it("matches other variables by a shared word, and any variable for a root issue", () => {
    expect(feedsPath("ARTEMIS_SPEND_PER_JOB_USD", ["models", "spend"])).toBe(true);
    expect(feedsPath("CLIENT_QUIVER_KEY", ["quiver", "key"])).toBe(true);
    expect(feedsPath("ARTEMIS_BUG_REPORTS", ["quiver", "key"])).toBe(false);
    expect(feedsPath("ARTEMIS_MODEL_DESIGN", ["timezone"])).toBe(false);
    expect(feedsPath("ANYTHING", [])).toBe(true);
  });

  it("sorts and dedupes", () => {
    expect(relevantUnsetEnv(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "TREG_ORG"], [["models", "keys"]])).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
  });
});
