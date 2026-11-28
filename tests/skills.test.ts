import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/errors.ts";
import { listAdapters, listSkillReferences, listSkills, loadAdapter, loadSkill, parseContract, readSkillFile, resolvePluginPaths, splitList } from "../src/skills/loader.ts";
import { parseRubricMarkdown, rubricFromQuiver, rubricToText } from "../src/scoring/rubric.ts";
import { PLUGIN } from "./helpers.ts";

describe("skill contract parsing", () => {
  it("splits comma lists, drops none, keeps parenthesised commas together", () => {
    expect(splitList("none")).toEqual([]);
    expect(splitList("")).toEqual([]);
    expect(splitList(undefined)).toEqual([]);
    expect(splitList("audience, topic ,format")).toEqual(["audience", "topic", "format"]);
    expect(splitList("week range (default the last full Monday, Sunday week), audience")).toEqual(["week range (default the last full Monday, Sunday week)", "audience"]);
  });

  it("reads every artemis-* key", () => {
    const c = parseContract({
      "artemis-inputs": "audience, topic",
      "artemis-reads": "positioning, voice",
      "artemis-pulls": "research",
      "artemis-writes": "artifact, decision",
      "artemis-adapters": "analytics, treg (optional), search-console (optional, via treg)",
      "artemis-output-type": "launch-kit",
      "artemis-public": "true",
      "artemis-decision": "per-item yes_no",
      "artemis-source": "coreyhaines31/marketingskills skills/launch @2bf95ed",
      "artemis-license": "MIT",
    });
    expect(c).toEqual({
      inputs: ["audience", "topic"],
      reads: ["positioning", "voice"],
      pulls: ["research"],
      writes: ["artifact", "decision"],
      adapters: [
        { name: "analytics", optional: false },
        { name: "treg", optional: true },
        { name: "search-console", optional: true },
      ],
      outputType: "launch-kit",
      public: true,
      decision: "per-item yes_no",
      source: "coreyhaines31/marketingskills skills/launch @2bf95ed",
      license: "MIT",
    });
  });

  it("defaults safely when metadata is missing or odd", () => {
    const c = parseContract(undefined);
    expect(c).toMatchObject({ inputs: [], outputType: null, public: false, decision: "none" });
    expect(parseContract({ "artemis-decision": "maybe", "artemis-output-type": "none" })).toMatchObject({ decision: "none", outputType: null });
  });
});

describe("skill loader", () => {
  it("loads skills, adapters and references from a plugin checkout", async () => {
    const s = await loadSkill("demo-report", PLUGIN);
    expect(s.contract.outputType).toBe("demo-report");
    expect(s.contract.adapters).toEqual([
      { name: "analytics", optional: false },
      { name: "search-console", optional: true },
      { name: "treg", optional: true },
    ]);
    expect(s.body).toContain("Write the report.");
    expect(await listSkills(PLUGIN)).toEqual(["conventions", "demo-post", "demo-report"]);
    expect(await listSkillReferences(s)).toEqual(["demo-report-template.md"]);
    expect(await readSkillFile(s, "references/demo-report-template.md")).toContain("Scorecard");
    await expect(readSkillFile(s, "../demo-post/SKILL.md")).rejects.toBeInstanceOf(ConfigError);
    const a = await loadAdapter("treg", PLUGIN);
    expect(a).toMatchObject({ category: "treg", tool: "treg", operations: ["call"] });
    expect(await listAdapters(PLUGIN)).toEqual(["treg"]);
  });

  it("rejects bad names and missing skills", async () => {
    await expect(loadSkill("../etc", PLUGIN)).rejects.toBeInstanceOf(ConfigError);
    await expect(loadSkill("nope", PLUGIN)).rejects.toThrow(/not found/);
    await expect(loadAdapter("nope", PLUGIN)).rejects.toThrow(/not found/);
    await expect(loadAdapter("Bad_Name", PLUGIN)).rejects.toBeInstanceOf(ConfigError);
  });

  it("resolves ARTEMIS_SKILLS_DIR as a plugin root or a skills dir, else the installed package", () => {
    const root = join(PLUGIN.skills, "..");
    expect(resolvePluginPaths(root)).toEqual({ skills: join(root, "skills"), adapters: join(root, "adapters") });
    expect(resolvePluginPaths(PLUGIN.skills)).toEqual({ skills: PLUGIN.skills, adapters: join(root, "adapters") });
    const installed = resolvePluginPaths(undefined);
    expect(installed.skills).toMatch(/node_modules[/\\]artemis-plugin[/\\]skills$/);
  });

  it("reads the installed artemis-plugin package's skills", async () => {
    const names = await listSkills(resolvePluginPaths(undefined));
    expect(names).toContain("conventions");
    const s = await loadSkill("content-strategy", resolvePluginPaths(undefined));
    expect(s.description.length).toBeGreaterThan(0);
  });
});

describe("rubrics", () => {
  it("parses the shipped rubric file format", async () => {
    const s = await loadSkill("demo-post", PLUGIN);
    const r = parseRubricMarkdown(await readSkillFile(s, "references/demo-post-rubric.md"));
    expect(r).toMatchObject({ outputType: "demo-post", audience: "any", shipped: true, high: 8, low: 5, max: 10 });
    expect(r.dimensions.map((d) => d.name)).toEqual(["Specificity", "Voice"]);
    expect(r.dimensions[0]!.scored).toBe("numbers and named things over adjectives.");
    expect(r.dimensions[0]!.mapsTo).toBe("Discovery.");
    expect(r.sureNo).toHaveLength(2);
    expect(r.shapePrompt).toContain("Two sentences");
    expect(rubricToText(r)).toContain("max 10");
  });

  it("normalises Quiver's rubric records", () => {
    expect(rubricFromQuiver(null)).toBeNull();
    expect(rubricFromQuiver({ rubric: { output_type: "x" } })).toBeNull();
    const r = rubricFromQuiver({ rubric: { output_type: "x", dimensions: [{ name: "A", what: "a", score_guide: { 0: "none" } }], sure_no: ["bad"], high: 7, low: 4 } })!;
    expect(r).toMatchObject({ outputType: "x", high: 7, low: 4, max: 5, sureNo: ["bad"] });
    const md = rubricFromQuiver({ content: "---\noutput_type: y\n---\n## Dimensions\n### 1. One\n**What's scored:** it\n" })!;
    expect(md.outputType).toBe("y");
  });
});
