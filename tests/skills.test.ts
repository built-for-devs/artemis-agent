import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/errors.ts";
import { Catalog, catalogPaths } from "../src/skills/catalog.ts";
import { closestNames } from "../src/skills/contract.ts";
import { loadSkill, LocalSkillSource, parseContract, QuiverSkillSource, rubricOf, skillSourceFor, splitList } from "../src/skills/loader.ts";
import { parseRubricMarkdown, rubricFromQuiver, rubricToText } from "../src/scoring/rubric.ts";
import { CATALOG, fakeQuiver, LOCAL } from "./helpers.ts";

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
  it("assembles a skill from a local catalog in get_skill's shape", async () => {
    const s = await loadSkill(LOCAL, "demo-report");
    expect(s).toMatchObject({ name: "demo-report", kind: "skill", catalogVersion: "0.9.0", runId: null, quiverTools: ["get_context", "get_metrics"] });
    expect(s.contract.outputType).toBe("demo-report");
    expect(s.contract.adapters).toEqual([
      { name: "analytics", optional: false },
      { name: "search-console", optional: true },
      { name: "treg", optional: true },
    ]);
    expect(s.body).toContain("Write the report.");
    expect(s.conventions).toContain("Quiver first.");
    expect(s.template).toContain("Scorecard");
    expect(s.rubric).toBeNull();
    expect(s.adapters).toEqual([]);
    expect(s.references).toEqual([{ uri: "artemis://skills/demo-report/references/method.md", kind: "reference" }]);
    expect(await LOCAL.readResource(s.references[0]!.uri)).toContain("usual range");
    await expect(LOCAL.readResource("artemis://skills/demo-report/references/../SKILL.md")).rejects.toBeInstanceOf(ConfigError);
    await expect(LOCAL.readResource("https://example.com/x")).rejects.toThrow(/not an Artemis resource/);
    await expect(LOCAL.readResource("artemis://adapters/demo-report/references/method.md")).rejects.toThrow(/not an Artemis resource/);

    const post = await loadSkill(LOCAL, "demo-post");
    expect(post.rubric).toMatchObject({ source: "shipped", output_type: "demo-post" });
    expect(rubricOf(post)).toMatchObject({ outputType: "demo-post", shipped: true, max: 10 });
    expect(post.example).toContain("thirty days");
    expect(post.quiverTools).toEqual(["get_context", "save_artifact"]);
  });

  it("lists skills and adapters, with the connectors a workspace has not configured", async () => {
    const listed = await LOCAL.listSkills();
    expect(listed.catalog_version).toBe("0.9.0");
    expect(listed.skills.map((x) => x.name)).toEqual(["demo-post", "demo-report"]);
    expect(listed.skills[1]).toMatchObject({ kind: "skill", output_type: "demo-report", adapters: ["analytics", "search-console", "treg"], needs_connector: ["analytics", "search-console", "treg"], installed: false });
    expect((await LOCAL.listSkills({ kind: "adapter" })).skills.map((x) => x.name)).toEqual(["analytics-posthog", "treg"]);
    expect((await LOCAL.listSkills({ kind: "all", filter: "posthog" })).skills.map((x) => x.name)).toEqual(["analytics-posthog"]);
    const ws = { rubric: async () => null, integrations: async () => ({ analytics: { tool: "posthog" }, search_console: { tool: "gsc" } }) };
    const local = new LocalSkillSource(CATALOG, ws);
    expect((await local.listSkills()).skills[1]!.needs_connector).toEqual(["treg"]);
    const s = await loadSkill(local, "demo-report");
    expect(s.adapters.map((a) => a.name)).toEqual(["analytics-posthog"]);
    expect(s.adapters[0]!.content).toContain("query_events");
    const adapter = await loadSkill(local, "treg");
    expect(adapter).toMatchObject({ kind: "adapter", runId: null, rubric: null, template: null });
  });

  it("refuses an unknown name with the three closest names", async () => {
    await expect(loadSkill(LOCAL, "demo-repot")).rejects.toThrow(/unknown skill "demo-repot"; closest: demo-report, demo-post, treg/);
    await expect(loadSkill(LOCAL, "../etc")).rejects.toBeInstanceOf(ConfigError);
    await expect(loadSkill(LOCAL, "conventions")).rejects.toThrow(/unknown skill/);
    expect(closestNames("weekly-reprt", ["weekly-report", "daily-review", "brief", "web"])[0]).toBe("weekly-report");
    expect(closestNames("x", ["a", "b", "c", "d"])).toHaveLength(3);
    expect(() => new Catalog("/nope")).toThrow(/no skills directory/);
    const pinned = mkdtempSync(join(tmpdir(), "artemis-pinned-"));
    mkdirSync(join(pinned, "skills"));
    writeFileSync(join(pinned, "skills", "PINNED_VERSION"), "v1.4.0\n");
    writeFileSync(join(pinned, "package.json"), JSON.stringify({ version: "0.0.1" }));
    expect(new Catalog(pinned).version()).toBe("v1.4.0");
    rmSync(join(pinned, "skills", "PINNED_VERSION"));
    writeFileSync(join(pinned, "PINNED_VERSION"), "v1.5.0");
    expect(new Catalog(pinned).version()).toBe("v1.5.0");
    rmSync(pinned, { recursive: true, force: true });
  });

  it("reads ARTEMIS_SKILLS_DIR as a catalog root or a skills directory, else uses Quiver", async () => {
    expect(catalogPaths(CATALOG)).toEqual({ root: CATALOG, skills: join(CATALOG, "skills"), adapters: join(CATALOG, "adapters") });
    expect(catalogPaths(join(CATALOG, "skills"))).toEqual({ root: CATALOG, skills: join(CATALOG, "skills"), adapters: join(CATALOG, "adapters") });
    const { client } = await fakeQuiver();
    expect(skillSourceFor(client, { ARTEMIS_SKILLS_DIR: CATALOG }).origin).toBe("local");
    expect(skillSourceFor(client, {}).origin).toBe("quiver");
    const local = skillSourceFor(client, { ARTEMIS_SKILLS_DIR: CATALOG });
    // The workspace half comes from Quiver: its demo-post rubric wins, and its analytics tool picks the adapter.
    const post = await loadSkill(local, "demo-post", { audience: "platform-engineers" });
    expect(post.rubric).toMatchObject({ source: "workspace" });
    expect((await loadSkill(local, "demo-report")).adapters.map((a) => a.name)).toEqual(["analytics-posthog"]);
  });

  it("loads over Quiver's MCP: get_skill opens a runner run, list_skills lists the catalog", async () => {
    const { client, fake } = await fakeQuiver({ dailyJobs: ["demo-report"] });
    const source = new QuiverSkillSource(client);
    const listed = await source.listSkills({ kind: "skill" });
    expect(listed.skills.map((x) => x.name)).toEqual(["demo-post", "demo-report"]);
    expect(listed.skills[1]!.needs_connector).toEqual(["treg"]);
    const s = await loadSkill(source, "demo-report", { host: "runner", audience: "platform-engineers", job: "weekly-demo", timeoutSec: 60, schedule: "weekly", force: false });
    expect(s.runId).toMatch(/^run_/);
    expect(s.refused).toBeNull();
    expect(s.expiredRunIds).toEqual([]);
    expect(s.rubric).toMatchObject({ source: "workspace", output_type: "demo-report" });
    expect(s.quiverTools).toEqual(["get_context", "get_metrics"]);
    expect(fake.runs.find((r) => r.id === s.runId)).toMatchObject({ job: "weekly-demo", status: "running" });
    // The runner lock: a second runner load under the same job still returns the skill, refused.
    const locked = await loadSkill(source, "demo-report", { host: "runner", job: "weekly-demo" });
    expect(locked).toMatchObject({ runId: null, refused: "locked", name: "demo-report" });
    expect(locked.body).toContain("Write the report.");
    // Another job on the same skill has its own lock; the job defaults to the skill name.
    expect((await loadSkill(source, "demo-report", { host: "runner" })).runId).toMatch(/^run_/);
    expect(fake.runs.at(-1)!.job).toBe("demo-report");
    // claude-app and scheduled runs are recorded, never locked or refused.
    const app = await loadSkill(source, "demo-report", { host: "claude-app" });
    expect(app.runId).toMatch(/^run_/);
    expect((await loadSkill(source, "treg", { host: "runner" })).runId).toBeNull();
    await expect(loadSkill(source, "demo-repot")).rejects.toThrow(/closest: demo-report/);
    expect(await source.readResource("artemis://skills/demo-report/references/method.md")).toContain("usual range");
    expect(client.calls).toContain("resource:artemis://skills/demo-report/references/method.md");
  });

  it("fetches the rubric and example from resources when the payload was split for size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "artemis-catalog-"));
    mkdirSync(join(dir, "skills", "big-plan", "references"), { recursive: true });
    mkdirSync(join(dir, "skills", "conventions"), { recursive: true });
    writeFileSync(join(dir, "skills", "conventions", "SKILL.md"), "---\nname: conventions\n---\nRules.");
    writeFileSync(
      join(dir, "skills", "big-plan", "SKILL.md"),
      `---\nname: big-plan\ndescription: "A plan."\nmetadata:\n  artemis-output-type: "big-plan"\n  artemis-quiver-tools: "get_context, save_artifact"\n---\n# Big plan\n\n${"Plan the quarter. ".repeat(7000)}`,
    );
    writeFileSync(join(dir, "skills", "big-plan", "references", "big-plan-template.md"), "# Template");
    writeFileSync(join(dir, "skills", "big-plan", "references", "big-plan-rubric.md"), readFileSync(join(CATALOG, "skills", "demo-post", "references", "demo-post-rubric.md"), "utf8").replace(/demo-post/g, "big-plan"));
    writeFileSync(join(dir, "skills", "big-plan", "references", "example-one.md"), "An example.");
    const local = new LocalSkillSource(dir);
    const raw = await local.getSkill("big-plan");
    expect(raw.rubric).toBeNull();
    expect(raw.example).toBeNull();
    expect(raw.template).toBe("# Template");
    expect(raw.resources.map((r) => r.kind)).toEqual(["rubric", "example"]);
    expect(raw.quiver_tools).toEqual(["get_context", "save_artifact"]);
    // A rubric resource has the inline rubric's shape.
    expect(JSON.parse(await local.readResource(raw.resources[0]!.uri))).toMatchObject({ source: "shipped", output_type: "big-plan" });
    const s = await loadSkill(local, "big-plan");
    expect(s.rubric).toMatchObject({ source: "shipped", output_type: "big-plan" });
    expect(rubricOf(s)).toMatchObject({ outputType: "big-plan", shipped: true });
    expect(s.example).toBe("An example.");
    expect(s.references).toEqual([]);
    // The workspace's rubric wins in the split resource too, and keeps its source.
    const ws = { rubric: async () => ({ output_type: "big-plan", dimensions: [{ name: "A", scored: "a", score_guide: "0..5" }], high: 8, low: 5 }), integrations: async () => ({}) };
    const own = await loadSkill(new LocalSkillSource(dir, ws), "big-plan");
    expect(own.rubric).toMatchObject({ source: "workspace" });
    expect(rubricOf(own)).toMatchObject({ outputType: "big-plan", shipped: false, max: 5 });
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads a rubric payload in any of its shapes", () => {
    expect(rubricOf({ rubric: null })).toBeNull();
    expect(rubricOf({ rubric: { source: "workspace", output_type: "x", content: JSON.stringify({ dimensions: [{ name: "A" }] }) } })).toMatchObject({ outputType: "x", max: 5 });
    expect(rubricOf({ rubric: { source: "workspace", output_type: "x", content: { dimensions: [] } } })).toBeNull();
  });
});

describe("rubrics", () => {
  it("parses the shipped rubric file format", async () => {
    const r = parseRubricMarkdown(readFileSync(join(CATALOG, "skills", "demo-post", "references", "demo-post-rubric.md"), "utf8"));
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
