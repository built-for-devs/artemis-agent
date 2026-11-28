import { describe, expect, it } from "vitest";
import { Gateway } from "../src/gateway/index.ts";
import { createRedactor } from "../src/gateway/redact.ts";
import { buildRegistry } from "../src/runner/tools.ts";
import { loadSkill } from "../src/skills/loader.ts";
import { startTelemetry } from "../src/telemetry/index.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { factoryFor, fakeQuiver, makeConfig, PLUGIN, ScriptedAdapter, text } from "./helpers.ts";

const PATCH = `@@ -1 +1 @@\n-old line\n+SECRET_PATCH_LINE ${"x".repeat(20_000)}`;

async function registry(log?: ReturnType<typeof startTelemetry>["log"]) {
  const { client } = await fakeQuiver();
  const skill = await loadSkill("demo-report", PLUGIN);
  const urls: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    return Response.json({ sha: "abc", commit: { message: "m" }, files: [{ filename: "a.ts", status: "modified", patch: PATCH, additions: 1, deletions: 1 }], total_commits: 1 });
  };
  const config = makeConfig({ connectors: { github: "ghp_123456789012345678901234" }, watch: { repos: ["acme/app"], siteRepos: ["acme/site"] } });
  const reg = await buildRegistry({ scopes: ["repo.read"], quiver: client, skill, config, plugin: PLUGIN, fetch, ...(log ? { log } : {}) });
  return { reg, urls };
}

describe("GitHub read tools", () => {
  it("only read watched or site repos with well-formed names", async () => {
    const { reg, urls } = await registry();
    for (const repo of ["other/repo", "acme/app/../../orgs", "acme/..", "../acme", "acme/app?x=1", "acme", "acme/app#", ".../x"]) {
      const res = await reg.execute({ id: "1", name: "github_commit", input: { repo, sha: "abc" } });
      expect(res.isError, repo).toBe(true);
    }
    const bad = await reg.execute({ id: "2", name: "github_compare", input: { repo: "acme/app", base: "main", head: "../../x" } });
    expect(bad.isError).toBe(true);
    expect(urls).toEqual([]);
    expect((await reg.execute({ id: "3", name: "github_commit", input: { repo: "ACME/App", sha: "abc" } })).isError).toBe(false);
    expect((await reg.execute({ id: "4", name: "github_compare", input: { repo: "acme/site", base: "v1.0", head: "main" } })).isError).toBe(false);
    expect(urls).toHaveLength(2);
  });

  it("truncates patch text in what the model sees", async () => {
    const { reg } = await registry();
    const res = await reg.execute({ id: "1", name: "github_commit", input: { repo: "acme/app", sha: "abc" } });
    const parsed = JSON.parse(res.output) as { files: { patch: string; patch_truncated: boolean }[] };
    expect(parsed.files[0]!.patch.length).toBeLessThanOrEqual(4_100);
    expect(parsed.files[0]!.patch_truncated).toBe(true);
  });

  it("never writes patch text to the run log, even with content logging on", async () => {
    for (const content of [false, true]) {
      const sink = new MemorySink();
      const config = makeConfig({ logs: { content } as never });
      const tel = startTelemetry({ config, job: "j", runId: "r1", redact: createRedactor([]), sink, env: {} });
      const { reg } = await registry(tel.log);
      const out = await reg.execute({ id: "c1", name: "github_commit", input: { repo: "acme/app", sha: "abc" } });
      const gw = new Gateway({ config, telemetry: tel, adapterFactory: factoryFor(new ScriptedAdapter([text("summary")])) });
      await gw.complete({
        tier: "draft",
        system: "s",
        messages: [
          { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "github_commit", input: { repo: "acme/app", sha: "abc" } }] },
          { role: "user", content: [{ type: "tool_result", id: "c1", name: "github_commit", output: out.output }] },
        ],
      });
      await tel.end("done");
      expect(sink.lines.join("\n")).not.toContain("SECRET_PATCH_LINE");
    }
  });
});
