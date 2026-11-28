import { describe, expect, it } from "vitest";
import { applyOverrides, evalSkill, formatEvalResult, loadEvalCases, type EvalCase } from "../src/eval/index.ts";
import { loadSkill } from "../src/skills/loader.ts";
import type { CompletionRequest } from "../src/gateway/types.ts";
import { factoryFor, FIXTURE_WORKSPACE, makeConfig, PLUGIN, ScriptedAdapter, text, toolCall } from "./helpers.ts";

const base: EvalCase[] = [
  { id: 1, prompt: "p1", expected_output: "", assertions: ["Checks for product-marketing.md", "Writes a scorecard"], files: [] },
  { id: 2, prompt: "p2", expected_output: "", assertions: ["Casual"], files: [] },
];

describe("quiver-overrides", () => {
  it("applies replace, then add, then appends new evals", () => {
    const out = applyOverrides(base, {
      skill_name: "x",
      replace: [{ id: 1, assertion: "Checks for product-marketing.md", with: "Calls get_context first" }],
      add: [{ id: 2, assertions: ["Ends with no decision"] }],
      new: [{ id: 3, prompt: "p3", expected_output: "", assertions: ["New one"], files: [] }],
    });
    expect(out.map((e) => e.assertions)).toEqual([["Calls get_context first", "Writes a scorecard"], ["Casual", "Ends with no decision"], ["New one"]]);
    expect(base[0]!.assertions[0]).toBe("Checks for product-marketing.md");
    expect(applyOverrides(base, null)).toEqual(base);
  });

  it("fails loudly when an override does not match", () => {
    expect(() => applyOverrides(base, { skill_name: "x", replace: [{ id: 1, assertion: "nope", with: "y" }], add: [], new: [] })).toThrow(/no assertion/);
    expect(() => applyOverrides(base, { skill_name: "x", replace: [], add: [{ id: 9, assertions: [] }], new: [] })).toThrow(/missing eval 9/);
    expect(() => applyOverrides(base, { skill_name: "x", replace: [], add: [], new: [{ ...base[0]! }] })).toThrow(/already exists/);
  });

  it("loads evals.json with quiver-overrides.json from a skill folder", async () => {
    const s = await loadSkill("demo-report", PLUGIN);
    const cases = loadEvalCases(s.dir);
    expect(cases.map((c) => c.id)).toEqual([1, 2, 3]);
    expect(cases[0]!.assertions[0]).toBe("Calls get_context before asking questions");
    expect(cases[1]!.assertions).toContain("Ends with no decision");
  });
});

describe("artemis eval", () => {
  it("runs each prompt against the fixture workspace and grades every assertion with the judge tier", async () => {
    const adapter = new ScriptedAdapter([], (req: CompletionRequest) => {
      if (req.purpose === "eval-grade") {
        const user = (req.messages[0]!.content[0] as { text: string }).text;
        const assertions = [...user.matchAll(/^\d+\. (.+)$/gm)].map((m) => m[1]!);
        return text(JSON.stringify({ results: assertions.map((a) => ({ assertion: a, pass: !a.includes("engineering-leaders"), reason: "checked" })) }));
      }
      const last = req.messages.at(-1)!;
      if (last.content.some((p) => p.type === "tool_result")) return text("Scorecard written.");
      return toolCall("get_context", {});
    });
    const res = await evalSkill("demo-report", { config: makeConfig(), fixtureDir: FIXTURE_WORKSPACE, plugin: PLUGIN, adapterFactory: factoryFor(adapter) });
    expect(res.cases).toHaveLength(3);
    expect(res.passed).toBe(false);
    expect(res.cases[2]!.results[0]).toMatchObject({ pass: false });
    expect(res.costUsd).toBeGreaterThan(0);
    const grade = adapter.requests.find((r) => r.req.purpose === "eval-grade")!;
    expect(grade.model).toBe("claude-haiku-5-5");
    expect((grade.req.messages[0]!.content[0] as { text: string }).text).toContain("Tool calls in order: get_context");
    const printed = formatEvalResult(res);
    expect(printed).toMatch(/^FAIL demo-report/);
    expect(printed).toContain("FAIL Uses the engineering-leaders audience entry (checked)");
  });

  it("marks a case failed when the run errors", async () => {
    const adapter = new ScriptedAdapter([], () => {
      throw new Error("provider down");
    });
    const res = await evalSkill("demo-report", { config: makeConfig(), fixtureDir: FIXTURE_WORKSPACE, plugin: PLUGIN, adapterFactory: factoryFor(adapter) });
    expect(res.cases.every((c) => c.error === "provider down")).toBe(true);
    expect(formatEvalResult(res)).toContain("error: provider down");
  });
});
