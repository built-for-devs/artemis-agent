// The same agent bug hit by several jobs is one bug: one "Report this bug to Built for Devs?"
// decision, naming every job that hit it. The fingerprint leaves the skill and job out.
import { describe, expect, it } from "vitest";
import { BugReportSchema } from "../src/bugs/contract.ts";
import { jobKey, REPORT_QUESTION } from "../src/bugs/reporter.ts";
import { MemoryBugStore } from "../src/bugs/store.ts";
import type { FakeQuiver } from "../src/eval/fake-quiver.ts";
import type { ProviderResult } from "../src/gateway/types.ts";
import { defineJob, type JobDefinition } from "../src/job.ts";
import { runJob } from "../src/runner/index.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { factoryFor, fakeQuiver, finish, fixedNow, makeConfig, ScriptedAdapter, workspace } from "./helpers.ts";

const JOBS = ["weekly-report", "context-health", "os-health"];
const jobNamed = (name: string): JobDefinition => defineJob({ name, skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", "quiver.saveArtifact"], timeoutSec: 60, hosted: true });

const cut = (outputTokens: number): ProviderResult => ({ text: '{"dimensions":[{"name":"Specificity","score":4,"reason":"The post', toolCalls: [], usage: { inputTokens: 3000, outputTokens }, stopReason: "max_tokens" });
const judgeCutOffTwice = () => new ScriptedAdapter([finish({ output: "Report.", headline: "1 report", line: "One." }), cut(8192), cut(16384)]);

/** Quiver with report_bug, answered by an agent key (which cannot answer decisions). */
async function agentQuiver() {
  const ws = { ...workspace(), settings: { agentKey: true } };
  const { fake, client } = await fakeQuiver({}, ws);
  fake.tools["report_bug"] = { description: "File a product bug.", handler: () => ({ status: "filed" }) };
  return { fake, client };
}

function deps(client: Awaited<ReturnType<typeof agentQuiver>>["client"], adapter: ScriptedAdapter, store: MemoryBugStore, maxPerDay = 10) {
  return { config: makeConfig({ bugReports: { mode: "ask", maxPerDay } }), quiver: client, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: fixedNow(), env: {}, bugs: { store, print: () => undefined } };
}

/** The jobs a person reading the decision sees: the summary's line, then each "Also seen" comment. */
function affectedJobs(d: Record<string, unknown>): string[] {
  const first = /^Jobs affected: (.+?)\. /m.exec(String(d["summary"] ?? ""));
  const comments = Array.isArray(d["comments"]) ? (d["comments"] as { body: string }[]) : [];
  return [...(first ? [first[1]!] : []), ...comments.flatMap((c) => /^Also seen in job (.+?)\.$/.exec(c.body)?.slice(1, 2) ?? [])];
}

const bugDecisions = (fake: FakeQuiver) => fake.decisions.filter((d) => d["question"] === REPORT_QUESTION);

describe("one decision per agent bug, across jobs", () => {
  for (const host of ["a host with a disk (one store across runs)", "a serverless host (a fresh store each run)"]) {
    it(`three jobs hitting the same judge cut-off raise one decision naming all three, on ${host}`, async () => {
      const { fake, client } = await agentQuiver();
      const shared = new MemoryBugStore();
      for (const name of JOBS) {
        const store = host.startsWith("a host with a disk") ? shared : new MemoryBugStore();
        const out = await runJob({ job: jobNamed(name) }, deps(client, judgeCutOffTwice(), store));
        expect(out.status).toBe("failed");
      }
      const decisions = bugDecisions(fake);
      expect(decisions).toHaveLength(1);
      const d = decisions[0]!;
      expect(d["idempotency_key"]).toMatch(/^bug:artemis-agent:run_failed:[0-9a-f]{16}$/);
      expect(String(d["idempotency_key"])).not.toMatch(/^(auto|score):|#/);
      expect(affectedJobs(d).sort()).toEqual([...JOBS].sort());
      expect(String(d["summary"])).toContain("Jobs affected: weekly-report.");
      expect((d["comments"] as { body: string }[]).map((c) => c.body)).toEqual(["Also seen in job context-health.", "Also seen in job os-health."]);
      // An agent's comment is only a comment: the decision still waits for a person.
      expect(d["status"]).toBe("pending");
      // The same job hitting it again adds nothing.
      await runJob({ job: jobNamed("os-health") }, { ...deps(client, judgeCutOffTwice(), new MemoryBugStore()), now: fixedNow("2026-11-28T10:00:00.000Z") });
      expect(bugDecisions(fake)).toHaveLength(1);
      expect(d["comments"]).toHaveLength(2);
    });
  }

  it("two different bugs raise two decisions", async () => {
    const { fake, client } = await agentQuiver();
    const store = new MemoryBugStore();
    await runJob({ job: jobNamed("weekly-report") }, deps(client, judgeCutOffTwice(), store));
    const crashing = new ScriptedAdapter([() => { throw new TypeError("Cannot read properties of undefined (reading 'content')"); }]);
    await runJob({ job: jobNamed("context-health") }, deps(client, crashing, store));
    const decisions = bugDecisions(fake);
    expect(decisions).toHaveLength(2);
    const fingerprints = decisions.map((d) => BugReportSchema.parse((d["action"] as { params: { report: unknown } }).params.report).fingerprint);
    expect(new Set(fingerprints).size).toBe(2);
    expect(decisions.map((d) => affectedJobs(d))).toEqual([["weekly-report"], ["context-health"]]);
  });

  it("linking to the open decision does not count against the daily cap", async () => {
    const { fake, client } = await agentQuiver();
    const store = new MemoryBugStore();
    for (const name of JOBS) await runJob({ job: jobNamed(name) }, deps(client, judgeCutOffTwice(), store, 1));
    expect(bugDecisions(fake)).toHaveLength(1);
    expect(affectedJobs(bugDecisions(fake)[0]!)).toHaveLength(3);
    // A different bug the same day is over the cap of one: no second decision.
    const crashing = new ScriptedAdapter([() => { throw new TypeError("Cannot read properties of undefined (reading 'content')"); }]);
    await runJob({ job: jobNamed("social-pipeline") }, deps(client, crashing, store, 1));
    expect(bugDecisions(fake)).toHaveLength(1);
  });

  it("keeps the affected jobs as data (hashes on the decision and in the store), not read back from its text", async () => {
    const { fake, client } = await agentQuiver();
    const store = new MemoryBugStore();
    for (const name of JOBS) await runJob({ job: jobNamed(name) }, deps(client, judgeCutOffTwice(), store));
    const d = bugDecisions(fake)[0]!;
    const params = (d["action"] as { params: Record<string, unknown> }).params;
    expect(params["jobs"]).toEqual([jobKey("weekly-report")]);
    expect(jobKey("weekly-report")).toMatch(/^[0-9a-f]{16}$/);
    expect(store.read().find((r) => r.decisionId === d.id)?.jobs).toEqual(JOBS.map(jobKey));
    // A person edits the summary: the raising job is still known, so it is not added again.
    d["summary"] = "Edited by a person.";
    await runJob({ job: jobNamed("weekly-report") }, { ...deps(client, judgeCutOffTwice(), new MemoryBugStore()), now: fixedNow("2026-11-28T10:00:00.000Z") });
    expect(d["comments"]).toHaveLength(2);
  });

  it("joining a decision another process raised does not use a daily slot", async () => {
    const { fake, client } = await agentQuiver();
    // Another host raised it; this one has a fresh store and a cap of one.
    await runJob({ job: jobNamed("weekly-report") }, deps(client, judgeCutOffTwice(), new MemoryBugStore()));
    const store = new MemoryBugStore();
    await runJob({ job: jobNamed("context-health") }, deps(client, judgeCutOffTwice(), store, 1));
    expect(bugDecisions(fake)).toHaveLength(1);
    const crashing = new ScriptedAdapter([() => { throw new TypeError("Cannot read properties of undefined (reading 'content')"); }]);
    await runJob({ job: jobNamed("os-health") }, deps(client, crashing, store, 1));
    expect(bugDecisions(fake)).toHaveLength(2);
  });

  it("never comments with a person's key, where a comment would answer the decision", async () => {
    const { fake, client } = await fakeQuiver();
    fake.tools["report_bug"] = { description: "File a product bug.", handler: () => ({ status: "filed" }) };
    for (const name of JOBS.slice(0, 2)) await runJob({ job: jobNamed(name) }, deps(client, judgeCutOffTwice(), new MemoryBugStore()));
    const [d] = bugDecisions(fake);
    expect(bugDecisions(fake)).toHaveLength(1);
    expect(d!["comments"]).toBeUndefined();
    expect(d!["status"]).toBe("pending");
  });
});
