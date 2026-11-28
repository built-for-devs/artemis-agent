import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findRunLog } from "../src/commands/logs.ts";
import { OutboundActionSchema } from "../src/connectors/index.ts";
import { ForbiddenToolError } from "../src/errors.ts";
import { createRedactor } from "../src/gateway/redact.ts";
import { FORBIDDEN_TOOLS } from "../src/quiver/tools.ts";
import { runLogPath, startTelemetry } from "../src/telemetry/index.ts";
import { fakeQuiver, makeConfig } from "./helpers.ts";

describe("run ids in log paths", () => {
  it("joins only ids matching ^[A-Za-z0-9_-]+$", () => {
    const config = makeConfig({ logs: { dir: "/tmp/artemis-runs" } as never });
    expect(runLogPath(config, "weekly-report", "run_42")).toBe("/tmp/artemis-runs/weekly-report/run_42.jsonl");
    for (const bad of ["../../etc/passwd", "a/b", "..", "a.b", ""]) expect(() => runLogPath(config, "weekly-report", bad)).toThrow(/run id/);
    expect(() => runLogPath(config, "../x", "run_1")).toThrow(/job/);
  });

  it("keeps logging to the local file when Quiver hands back an unsafe run id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-logs-"));
    const tel = startTelemetry({ config: makeConfig({ logs: { dir } as never }), job: "j", runId: "local-1", redact: createRedactor([]), env: {} });
    tel.setRunId("../../escape");
    tel.log.event("after");
    await tel.end("done");
    expect(existsSync(join(dir, "j", "local-1.jsonl"))).toBe(true);
    expect(existsSync(join(dir, "escape.jsonl"))).toBe(false);
  });

  it("artemis logs refuses ids with dots or slashes", () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-find-"));
    mkdirSync(join(dir, "j"));
    writeFileSync(join(dir, "j", "run_1.jsonl"), "{}\n");
    expect(findRunLog(dir, "run_1")).toBe(join(dir, "j", "run_1.jsonl"));
    expect(findRunLog(dir, "..")).toBeNull();
    expect(findRunLog(dir, "run_1.x")).toBeNull();
  });
});

describe("connector repo names", () => {
  it("reject ..", () => {
    const pr = (repo: string) => OutboundActionSchema.safeParse({ connector: "github", op: "pull_request", repo, title: "t", files: [{ path: "a.md", content: "x" }] }).success;
    expect(pr("acme/site.docs")).toBe(true);
    for (const bad of ["acme/..", "../site", "acme/a..b", "acme", "acme/site/x"]) expect(pr(bad)).toBe(false);
  });
});

describe("forbidden Quiver tools", () => {
  it("include restore_context_version, which the client refuses and never lists", async () => {
    expect(FORBIDDEN_TOOLS).toContain("restore_context_version");
    const { client } = await fakeQuiver();
    await expect(client.call("restore_context_version", { version: 1 })).rejects.toBeInstanceOf(ForbiddenToolError);
    expect((await client.listTools()).map((t) => t.name)).not.toContain("restore_context_version");
  });
});
