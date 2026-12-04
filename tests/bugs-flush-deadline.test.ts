// The pre-finish bug flush ends when its budget does: it stops between drafts, keeps Quiver's
// 429 waits off until the flush has actually ended, leaves no "sending" reservation behind, and
// is skipped when the run has too little time left. A reservation a dead process left is stale
// after an hour.
import { describe, expect, it } from "vitest";
import { flushBeforeFinish, FLUSH_MIN_TIME_LEFT_MS } from "../src/bugs/flush.ts";
import { BugReporter } from "../src/bugs/reporter.ts";
import { admit, MemoryBugStore, reserve, SENDING_STALE_MS, type BugRecord } from "../src/bugs/store.ts";
import type { QuiverClient } from "../src/quiver/client.ts";
import { MemorySink, RunLog } from "../src/telemetry/logger.ts";
import { fakeQuiver, fixedNow, makeConfig } from "./helpers.ts";

const NOW = new Date("2026-11-27T10:00:00.000Z");
const log = () => new RunLog({ job: "demo-job", runId: "run_1", sink: new MemorySink(), redact: (v) => v });
const toolError = (tool: string) => ({ source: "tool_error" as const, tool, message: "Internal error: relation artifacts_v2 does not exist", via: "code" as const, skill: "demo-post", job: "demo-job" });

/** A Quiver client stand-in that records each wait guard set on it. */
function guardRecorder() {
  const guards: ((ms: number) => boolean)[] = [];
  return { guards, quiver: { setWaitGuard: (g: (ms: number) => boolean) => guards.push(g) } as unknown as QuiverClient };
}

describe("flushBeforeFinish", () => {
  it("aborts the flush at the budget and puts the run's 429 guard back right away", async () => {
    let release: () => void = () => undefined;
    let seen: AbortSignal | undefined;
    const bugs = {
      flush: (opts?: { signal?: AbortSignal }) => {
        seen = opts?.signal;
        return new Promise<[]>((resolve) => (release = () => resolve([])));
      },
    } as unknown as BugReporter;
    const { guards, quiver } = guardRecorder();
    const runGuard = () => true;
    const out = await flushBeforeFinish({ bugs, quiver, waitGuard: runGuard, log: log(), budgetMs: 20 });
    expect(out).toEqual({ held: 0, asked: [] });
    expect(seen?.aborted).toBe(true);
    // The budget is spent: the run's own guard is back at once, though the flush still hangs.
    expect(guards[0]!(1)).toBe(false);
    expect(guards.at(-1)).toBe(runGuard);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(guards.at(-1)).toBe(runGuard);
  });

  it("is skipped when less than 30 s is left before the run's deadline", async () => {
    let called = false;
    const bugs = { flush: async () => ((called = true), []) } as unknown as BugReporter;
    const sink = new MemorySink();
    const { guards, quiver } = guardRecorder();
    const out = await flushBeforeFinish({ bugs, quiver, waitGuard: () => true, log: new RunLog({ job: "j", runId: "r", sink, redact: (v) => v }), timeLeftMs: FLUSH_MIN_TIME_LEFT_MS - 1 });
    expect(FLUSH_MIN_TIME_LEFT_MS).toBe(30_000);
    expect(called).toBe(false);
    expect(out).toEqual({ held: 0, asked: [] });
    expect(guards).toHaveLength(0);
    expect(sink.records().find((r) => r["event"] === "bug.flush_skipped")).toMatchObject({ time_left_ms: FLUSH_MIN_TIME_LEFT_MS - 1 });
  });

  it("gives the flush no more than the time left minus 30 s", async () => {
    const bugs = { flush: (opts?: { signal?: AbortSignal }) => new Promise<[]>((resolve) => opts?.signal?.addEventListener("abort", () => resolve([]))) } as unknown as BugReporter;
    const sink = new MemorySink();
    const { quiver } = guardRecorder();
    const started = Date.now();
    await flushBeforeFinish({ bugs, quiver, waitGuard: () => true, log: new RunLog({ job: "j", runId: "r", sink, redact: (v) => v }), budgetMs: 60_000, timeLeftMs: FLUSH_MIN_TIME_LEFT_MS + 30 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(sink.records().find((r) => r["event"] === "bug.flush_slow")).toMatchObject({ budget_ms: 30 });
  });
});

describe("BugReporter.flush with a signal", () => {
  it("stops between drafts once the signal is aborted, and leaves no sending record", async () => {
    const { fake, client } = await fakeQuiver();
    fake.tools["report_bug"] = { description: "File a product bug with Built for Devs.", handler: () => ({ status: "filed" }) };
    const store = new MemoryBugStore();
    const controller = new AbortController();
    const reporter = new BugReporter({ config: makeConfig({ bugReports: { mode: "ask" } }), quiver: client, store, log: log, now: fixedNow(), print: () => undefined });
    reporter.capture(toolError("save_artifact"));
    reporter.capture(toolError("update_artifact"));
    reporter.capture(toolError("list_jobs"));
    // The first draft's decision is raised, then the budget runs out.
    const createDecision = client.raiseDecision.bind(client);
    client.raiseDecision = async (d) => {
      const r = await createDecision(d);
      controller.abort();
      return r;
    };
    const out = await reporter.flush({ signal: controller.signal });
    expect(out.map((o) => o.outcome)).toEqual(["asked"]);
    expect(store.read().map((r) => r.outcome)).toEqual(["asked"]);
  });

  it("clears its reservation when sending throws", async () => {
    const { fake, client } = await fakeQuiver();
    fake.tools["report_bug"] = { description: "File a product bug with Built for Devs.", handler: () => ({ status: "filed" }) };
    const store = new MemoryBugStore();
    const reporter = new BugReporter({ config: makeConfig({ bugReports: { mode: "ask" } }), quiver: client, store, log: log, now: fixedNow(), print: () => {
      throw new Error("stdout closed");
    } });
    client.raiseDecision = async () => {
      throw new Error("socket closed");
    };
    reporter.capture(toolError("save_artifact"));
    await reporter.flush();
    expect(store.read().filter((r) => r.outcome === "sending")).toEqual([]);
  });
});

describe("stale sending reservations", () => {
  const rec = (outcome: string, ageMs: number): BugRecord => ({ fingerprint: "fp", outcome, at: new Date(NOW.getTime() - ageMs).toISOString() });

  it("a sending record older than an hour no longer blocks the fingerprint or counts toward the cap", () => {
    expect(SENDING_STALE_MS).toBe(3_600_000);
    expect(admit([rec("sending", SENDING_STALE_MS + 1)], "fp", NOW, 1)).toBe("ok");
    expect(admit([rec("sending", 60_000)], "fp", NOW, 5)).toBe("seen_recently");
    expect(admit([rec("asked", SENDING_STALE_MS + 1)], "fp", NOW, 5)).toBe("seen_recently");
  });

  it("reserving drops a stale sending record", () => {
    const store = new MemoryBugStore();
    store.write([rec("sending", SENDING_STALE_MS + 1)]);
    expect(reserve(store, "fp", NOW, 5)).toBe("ok");
    expect(store.read()).toEqual([{ fingerprint: "fp", outcome: "sending", at: NOW.toISOString() }]);
  });
});
