import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeQuiver, loadFixtureWorkspace, loadShippedRubrics, mergeOverlay, withShippedRubrics } from "../src/eval/fake-quiver.ts";
import { guideObject, normalizeRubric } from "../src/eval/fake-quiver-workspace.ts";
import { brandNames, buildEvalWorkspace, stripFixtureNote, wantsTreg } from "../scripts/claude-code-eval/eval-workspace.ts";
import { answerTreg } from "../scripts/claude-code-eval/fake-treg.ts";
import { synthWorkspace } from "../scripts/claude-code-eval/synth.ts";
import { FIXTURE_WORKSPACE, ROOT } from "./helpers.ts";

const PLUGIN_DIR = join(ROOT, "node_modules", "artemis-plugin");

async function call(fake: FakeQuiver, tool: string, args: Record<string, unknown> = {}) {
  const res = await fake.callTool(tool, args);
  let body: unknown = res.text;
  try {
    body = JSON.parse(res.text);
  } catch {
    // a text result
  }
  return { ...res, body: body as any };
}

describe("fake Quiver tools in Quiver Hosted's shapes", () => {
  const fake = () => new FakeQuiver(loadFixtureWorkspace(FIXTURE_WORKSPACE), { now: () => new Date("2026-11-27T09:00:00Z") });

  it("returns the active context row and audiences by slug", async () => {
    const f = fake();
    const ctx = (await call(f, "get_context")).body;
    expect(ctx.version).toBe(6);
    expect(ctx.audiences.map((a: { slug: string }) => a.slug)).toEqual(expect.arrayContaining(["backend-leads", "developer-advocates", "api-product-teams"]));
    expect((await call(f, "get_audience", { slug: "backend-leads" })).body.name).toBe("Backend leads");
    expect((await call(f, "get_audience", { slug: "nobody" })).text).toMatch(/No audience 'nobody'. Known:/);
    const history = (await call(f, "get_context_history", { limit: 3 })).body;
    expect(history.map((v: { version: number }) => v.version)).toEqual([6, 5, 4]);
  });

  it("lists every tool the skills call with an argument schema, and validates arguments", async () => {
    const f = fake();
    const names = f.listTools().map((t) => t.name);
    for (const t of ["list_memories", "get_campaign", "get_content_metrics", "get_context_history", "get_audience", "comment_decision", "add_distribution", "get_this_week", "groom"]) expect(names).toContain(t);
    const create = f.listTools().find((t) => t.name === "create_task")!;
    expect((create.inputSchema["properties"] as Record<string, unknown>)["title"]).toBeTruthy();
    expect((await call(f, "create_task", { title: "x", due_date: "next week" })).text).toMatch(/due_date: Use YYYY-MM-DD/);
  });

  it("serves memories, campaigns and content metrics", async () => {
    const f = fake();
    const me = (await call(f, "list_memories", { scope: "me" })).body;
    expect(me[0].status).toBe("active");
    expect(me.some((m: { fact: string }) => /bullet points/.test(m.fact))).toBe(true);
    expect((await call(f, "recall", { query: "bullet points in drafts", scope: "me" })).body[0].id).toBe("mem_1");
    expect((await call(f, "forget", { id: "mem_1", scope: "me" })).body).toEqual({ id: "mem_1", deleted: true });
    const campaign = (await call(f, "get_campaign", { name: "Replay" })).body;
    expect(campaign.id).toBe("cmp_replay");
    expect(campaign.artifacts.length).toBeGreaterThan(0);
    const metrics = (await call(f, "get_content_metrics", { slug: "webhook-outage-postmortem" })).body;
    expect(metrics.trend).toBe("growing");
    expect(metrics.snapshot_count).toBe(8);
    const cal = (await call(f, "get_content_calendar", { from: "2026-12-01", to: "2026-12-31" })).body;
    expect(cal.scheduled.map((p: { id: string }) => p.id)).toContain("cnt_6");
  });

  it("answers decisions by type and completes only answered ones", async () => {
    const f = fake();
    const pending = (await call(f, "list_decisions", { status: "pending" })).body;
    expect(new Set(pending.map((d: { type: string }) => d.type))).toEqual(new Set(["yes_no", "pick_one", "answer", "yes_with_changes"]));
    expect((await call(f, "answer_decision", { id: "dec_802", answer: { choice: "pick", text: "nope" } })).text).toMatch(/Pick one of: replay, outage, digest/);
    expect((await call(f, "answer_decision", { id: "dec_802", answer: { choice: "pick", text: "replay" } })).body.status).toBe("answered");
    expect((await call(f, "complete_decision", { id: "dec_801" })).text).toMatch(/not been answered/);
    expect((await call(f, "create_decision", { type: "pick_one", question: "Which?", options: [{ key: "a", label: "A" }] })).text).toMatch(/at least two options/);
  });

  it("keeps eight weekly visibility runs and computes the trend", async () => {
    const hist = (await call(fake(), "get_visibility_history", { set: "webhook-delivery" })).body;
    expect(hist.runs).toHaveLength(8);
    expect(hist.trend).toMatchObject({ score: 37.5, vsPrevious: -0.7 });
    const res = await call(fake(), "record_visibility_run", { set: "nope", answers: [{ prompt: "p", group: "branded", engine: "chatgpt" }] });
    expect(res.text).toMatch(/No prompt set 'nope'/);
  });

  it("reports unavailable this-week lists and drops removed tools", async () => {
    const ws = mergeOverlay(loadFixtureWorkspace(FIXTURE_WORKSPACE), { settings: { thisWeekUnavailable: ["overdueTasks", "tasksDue"], removeTools: ["list_decisions"] }, runs: [] });
    const f = new FakeQuiver(ws);
    const week = (await call(f, "get_this_week")).body;
    expect(week.unavailable).toEqual(["overdueTasks", "tasksDue"]);
    expect(week.quiet).toBe(false);
    expect(f.listTools().map((t) => t.name)).not.toContain("list_decisions");
    expect((await call(f, "list_runs")).body).toEqual([]);
  });
});

describe("shipped rubrics as workspace rubrics", () => {
  it("parses score guides into Quiver's guide object", () => {
    expect(guideObject("- 0 = none\n- 2 = some\n- 4 = most\n- 5 = all")).toEqual({ "0": "none", "2": "some", "4": "most", "5": "all" });
    expect(guideObject("0 none; 2 some; 4 most; 5 all")).toEqual({ "0": "none", "2": "some", "4": "most", "5": "all" });
    expect(normalizeRubric({ output_type: "x", audience: "any", dimensions: [] })["audience"]).toBeNull();
  });

  it("answers get_rubric for every output type the plugin ships", async () => {
    const shipped = loadShippedRubrics(PLUGIN_DIR);
    expect(shipped.length).toBeGreaterThan(150);
    const f = new FakeQuiver(withShippedRubrics(loadFixtureWorkspace(FIXTURE_WORKSPACE), shipped));
    for (const type of ["page-copy", "launch-kit", "cold-email-sequence", "comparison-page", "ai-visibility-report", "daily-review", "context-health-report"]) {
      const r = (await call(f, "get_rubric", { output_type: type })).body;
      expect(r.output_type, type).toBe(type);
      expect(r.dimensions[0].guide).toHaveProperty("5");
      expect(r.match).toBe("general");
    }
    const removed = new FakeQuiver(withShippedRubrics({ ...loadFixtureWorkspace(FIXTURE_WORKSPACE), settings: { removeRubrics: ["launch-kit"] } }, shipped));
    expect((await call(removed, "get_rubric", { output_type: "launch-kit" })).text).toMatch(/No rubric for output type 'launch-kit'/);
  });
});

describe("eval workspace assembly", () => {
  const c = (prompt: string, assertions: string[] = []) => ({ id: 1, prompt, expected_output: "", assertions, files: [] });

  it("merges overlays: objects by key, arrays replace, '+' appends, null removes", () => {
    const base = loadFixtureWorkspace(FIXTURE_WORKSPACE);
    const ws = mergeOverlay(base, { "research+": [{ id: "res_80" }], decisions: [], integrations: { crm: null }, context: { brandVoice: "Loud." }, settings: { agentKey: true, person: null } });
    expect(ws.research.map((r) => r["id"])).toContain("res_80");
    expect(ws.research.length).toBe(base.research.length + 1);
    expect(ws.decisions).toEqual([]);
    expect(ws.integrations).not.toHaveProperty("crm");
    expect(ws.context["brandVoice"]).toBe("Loud.");
    expect(ws.context["version"]).toBe(6);
    expect(ws.settings).toMatchObject({ agentKey: true });
    expect(ws.settings).not.toHaveProperty("person");
    expect(mergeOverlay(base, { context: null }).context).toEqual({});
    expect(base.integrations).toHaveProperty("crm");
  });

  it("connects Treg only when the eval expects it", () => {
    expect(wantsTreg(c("Run the set. Treg is connected."), null)).toBe(true);
    expect(wantsTreg(c("we only have an openai key, no treg"), null)).toBe(false);
    expect(wantsTreg(c("Run it", ["Uses Treg's AI-search tools"]), null)).toBe(true);
    expect(wantsTreg(c("Run it. Treg is connected."), { data: {}, treg: false, synth: false })).toBe(false);
  });

  it("strips fixture notes and layers synth, overlay and Treg", () => {
    expect(stripFixtureNote("Brief me. (Fixture: every list is empty.)")).toBe("Brief me.");
    const base = loadFixtureWorkspace(FIXTURE_WORKSPACE);
    const synth = { skill: "copywriting", id: 1, prompt_sha256: "x", describes_company: true, reason: "", context: { positioningStatement: "Onboarding software for HR directors." }, competitors: [{ name: "Asana", homepageUrl: null }], generated_at: "" };
    const synthOnly = buildEvalWorkspace({ base, shippedRubrics: [], synth, overlay: null, treg: true });
    expect(synthOnly.context["positioningStatement"]).toBe("Onboarding software for HR directors.");
    expect(synthOnly.research).toEqual([]);
    expect(synthOnly.integrations["treg"]).toMatchObject({ tool: "treg" });
    const overlaid = buildEvalWorkspace({ base, shippedRubrics: [], synth, overlay: { data: { decisions: [] }, synth: false }, treg: false });
    expect(overlaid.context["version"]).toBe(6);
    expect(overlaid.decisions).toEqual([]);
    expect(synthWorkspace(base, synth).competitors[0]).toMatchObject({ name: "Asana" });
    expect(brandNames(base).slice(0, 2)).toEqual(["Relaywire", "Hookstack"]);
  });

  it("gives canned Treg answers in the provider shapes", () => {
    const llm = answerTreg({ path: "dataforseo/ai_optimization/claude/llm_responses/live", body: [{ user_prompt: "best webhook service", model_name: "claude-opus-5", web_search: true }] }, ["Relaywire", "Hookstack"]);
    expect((llm.body as any).tasks[0].result[0].items[0].type).toBe("message");
    const serp = answerTreg({ path: "dataforseo.x.serp-google-ai-mode-live-advanced", body: [{ keyword: "webhook retries" }] }, ["Relaywire"]);
    expect((serp.body as any).tasks[0].result[0].items[0].type).toBe("ai_overview");
    expect(answerTreg({ path: "treg.ai-search.chatgpt.scrape", body: { q: "x" } }, ["A"]).body).toHaveProperty("output.answer");
    expect(answerTreg({ path: "nope/path" }, []).status).toBe(404);
  });
});
