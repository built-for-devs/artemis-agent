import { describe, expect, it } from "vitest";
import { FakeQuiver, loadFixtureWorkspace, loadShippedRubrics, mergeOverlay, withShippedRubrics } from "../src/eval/fake-quiver.ts";
import { guideObject, normalizeRubric } from "../src/eval/fake-quiver-workspace.ts";
import { appUrl, originForSlug } from "../src/eval/fake-quiver-links.ts";
import { brandNames, buildEvalWorkspace, promptRulesOut, skillAdapters, stripFixtureNote, wantsSource, wantsTreg } from "../scripts/claude-code-eval/eval-workspace.ts";
import { answerSource, dailyValue, eventKind, sourceOperations } from "../scripts/claude-code-eval/fake-sources.ts";
import { answerTreg } from "../scripts/claude-code-eval/fake-treg.ts";
import { synthSlug, synthWorkspace } from "../scripts/claude-code-eval/synth.ts";
import { CATALOG, FIXTURE_WORKSPACE } from "./helpers.ts";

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

  it("keeps ten weekly visibility runs and computes the trend", async () => {
    const hist = (await call(fake(), "get_visibility_history", { set: "webhook-delivery" })).body;
    expect(hist.runs).toHaveLength(10);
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

  it("answers get_rubric for every output type the catalog ships", async () => {
    const shipped = loadShippedRubrics(CATALOG);
    expect(shipped.map((r) => r["output_type"])).toEqual(["demo-post"]);
    const f = new FakeQuiver(withShippedRubrics(loadFixtureWorkspace(FIXTURE_WORKSPACE), shipped));
    const r = (await call(f, "get_rubric", { output_type: "demo-post" })).body;
    expect(r.output_type).toBe("demo-post");
    expect(r.match).toBe("general");
    const removed = new FakeQuiver(withShippedRubrics({ ...loadFixtureWorkspace(FIXTURE_WORKSPACE), settings: { removeRubrics: ["demo-post"] } }, shipped));
    expect((await call(removed, "get_rubric", { output_type: "demo-post" })).text).toMatch(/No rubric for output type 'demo-post'/);
  });

  it("serves list_skills and get_skill from a catalog directory per the contract", async () => {
    const f = new FakeQuiver(loadFixtureWorkspace(FIXTURE_WORKSPACE), { catalogDir: CATALOG, now: () => new Date("2026-11-27T09:00:00Z") });
    const listed = (await call(f, "list_skills", {})).body;
    expect(listed.catalog_version).toBe("0.9.0");
    expect(listed.skills.map((x: { name: string }) => x.name)).toEqual(["demo-post", "demo-report"]);
    expect((await call(f, "list_skills", { kind: "adapter" })).body.skills.map((x: { name: string }) => x.name)).toEqual(["analytics-posthog", "treg"]);
    const got = (await call(f, "get_skill", { name: "demo-report", host: "scheduled" })).body;
    expect(Object.keys(got).sort()).toEqual(["adapters", "catalog_version", "conventions", "example", "expired_run_ids", "kind", "name", "quiver_tools", "resources", "rubric", "run_id", "skill", "template"]);
    expect(got.adapters.map((a: { name: string }) => a.name)).toEqual(["analytics-posthog"]);
    expect(got.quiver_tools).toEqual(["get_context", "get_metrics"]);
    expect(f.runs.find((r) => r.id === got.run_id)).toMatchObject({ job: "demo-report", status: "running" });
    expect((await call(f, "get_skill", { name: "demo-reprot" })).text).toMatch(/closest: demo-report/);
    expect((await call(f, "get_skill", { name: "demo-post", host: "other" })).isError).toBe(true);
    const bare = new FakeQuiver(loadFixtureWorkspace(FIXTURE_WORKSPACE));
    expect((await call(bare, "list_skills")).text).toMatch(/No Artemis catalog/);
    await expect(bare.readResource("artemis://skills/demo-report/references/method.md")).rejects.toThrow(/No Artemis catalog/);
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

describe("app links on fake Quiver results", () => {
  const fake = () => new FakeQuiver(loadFixtureWorkspace(FIXTURE_WORKSPACE), { now: () => new Date("2026-11-27T09:00:00Z") });
  const O = "https://relaywire.quivergtm.dev";

  it("adds url to artifacts, content, research, campaigns and tasks on Quiver Hosted's routes", async () => {
    const f = fake();
    expect((await call(f, "list_artifacts", { limit: 1 })).body[0].url).toBe(`${O}/artifacts/art_101`);
    expect((await call(f, "get_artifact", { artifact_id: "art_101" })).body.url).toBe(`${O}/artifacts/art_101`);
    const pieces = (await call(f, "list_content")).body;
    expect(pieces.every((p: { id: string; url: string }) => p.url === `${O}/content/${p.id}`)).toBe(true);
    const cal = (await call(f, "get_content_calendar", { from: "2026-11-01", to: "2026-11-30" })).body;
    expect(cal.scheduled[0].url).toBe(`${O}/content/${cal.scheduled[0].id}`);
    expect((await call(f, "save_research_entry", { title: "t", source_type: "interview", raw_notes: "n" })).body.url).toMatch(new RegExp(`^${O}/research/res_`));
    const r = (await call(f, "list_research_entries")).body[0];
    expect(r.url).toBe(`${O}/research/${r.id}`);
    expect((await call(f, "list_campaigns")).body[0].url).toBe(`${O}/campaigns/cmp_unassigned`);
    const t = (await call(f, "list_tasks")).body[0];
    expect(t.url).toBe(`${O}/tasks?task=${t.id}`);
    const created = (await call(f, "create_task", { title: "Follow up" })).body;
    expect(created.url).toBe(`${O}/tasks?task=${created.id}`);
    expect((await call(f, "get_close_the_loop_queue")).body[0].artifact_url).toMatch(new RegExp(`^${O}/artifacts/`));
  });

  it("gives decisions url, artifact_url and content_url, and drops a link with no id", async () => {
    const f = fake();
    const ds = (await call(f, "list_decisions", { status: "pending" })).body;
    const withArtifact = ds.find((d: { id: string }) => d.id === "dec_801");
    expect(withArtifact).toMatchObject({ url: `${O}/decisions`, artifact_url: `${O}/artifacts/art_101` });
    expect(withArtifact).not.toHaveProperty("content_url");
    const made = (await call(f, "create_decision", { question: "Ship it?", content_id: "cnt_4" })).body;
    expect(made).toMatchObject({ url: `${O}/decisions`, content_url: `${O}/content/cnt_4` });
    expect(appUrl(O, "task", null)).toBeUndefined();
  });

  it("uses the workspace's own origin, and a synthesised company's slug", async () => {
    const base = loadFixtureWorkspace(FIXTURE_WORKSPACE);
    const f = new FakeQuiver({ ...base, settings: { ...base.settings, appOrigin: originForSlug("ferrowire") } });
    expect((await call(f, "list_artifacts", { limit: 1 })).body[0].url).toBe("https://ferrowire.quivergtm.dev/artifacts/art_101");
    expect(synthSlug({ companyName: "Ledger Bee" })).toBe("ledger-bee");
    expect(synthSlug({ name: "the company" })).toBe("synth");
    const synth = { skill: "x", id: 1, prompt_sha256: "x", describes_company: true, reason: "", context: { name: "Pay Pal Pro" }, competitors: [], generated_at: "" };
    expect(synthWorkspace(base, synth).settings.appOrigin).toBe("https://pay-pal-pro.quivergtm.dev");
  });
});

describe("fake analytics and search-console sources", () => {
  const ws = () => loadFixtureWorkspace(FIXTURE_WORKSPACE);
  const body = (r: { body: unknown }) => r.body as any;

  it("answers analytics from the metric snapshot history, and nothing past it", () => {
    const w = ws();
    expect(sourceOperations("analytics")).toEqual(["query_events", "funnel", "page_results_by_utm"]);
    expect(eventKind(w, "user_signed_up")).toBe("signups");
    expect(eventKind(w, "$pageview")).toBe("sessions");
    expect(eventKind(w, "checkout")).toBeNull();
    const daily = body(answerSource("analytics", "query_events", { event: "user_signed_up", from: "2026-11-24", to: "2026-11-27", interval: "day" }, w));
    const snap = (d: string) => w.metrics.find((m) => m["metric"] === "signups_1d" && String(m["captured_at"]).startsWith(d))?.["value"];
    expect(daily.rows.map((r: { period: string; events: number }) => [r.period, r.events])).toEqual([["2026-11-24", snap("2026-11-24")], ["2026-11-25", snap("2026-11-25")], ["2026-11-26", snap("2026-11-26")]]);
    // A weekly snapshot spreads over the seven days that end on its capture day.
    const week = body(answerSource("analytics", "query_events", { event: "$pageview", from: "2026-10-27", to: "2026-11-02" }, w));
    const weekly = w.metrics.find((m) => m["metric"] === "sessions_7d" && String(m["captured_at"]).startsWith("2026-11-02"))?.["value"];
    expect(week.total_events).toBe(weekly);
    expect(dailyValue(w, "analytics", "sessions", Date.parse("2026-01-01T00:00:00Z"))).toBeNull();
    const broken = body(answerSource("analytics", "query_events", { event: "signed_up", from: "2026-11-26", to: "2026-11-26", breakdown: "$referring_domain" }, w));
    expect(broken.rows.reduce((a: number, r: { events: number }) => a + r.events, 0)).toBe(broken.total_events);
    expect(body(answerSource("analytics", "query_events", { event: "checkout", from: "2026-11-01", to: "2026-11-02" }, w))).toEqual({ rows: [], total_events: 0, total_users: 0 });
  });

  it("follows an overlay's metric rows, so a doubled day reads doubled", () => {
    const w = mergeOverlay(ws(), { "metrics+": [{ source: "analytics", metric: "signups_1d", value: 9, unit: "count", period: "day", captured_at: "2026-11-26T23:00:00.000Z" }] });
    expect(body(answerSource("analytics", "query_events", { event: "user_signed_up", from: "2026-11-26", to: "2026-11-26" }, w)).total_events).toBe(9);
  });

  it("serves an overlay's method.md slugs: 1d days, 28-day windows and the average position", () => {
    const at = (d: string) => `${d}T23:00:00.000Z`;
    const row = (source: string, metric: string, value: number, period: string, d: string) => ({ source, metric, value, unit: "x", period, captured_at: at(d), run_id: null });
    const w = mergeOverlay(ws(), {
      metrics: [
        row("analytics", "sessions_1d", 832, "day", "2026-11-26"),
        row("analytics", "signups_1d", 4, "day", "2026-11-26"),
        row("analytics", "signups_28d", 110, "28d", "2026-11-26"),
        row("search_console", "search_clicks_28d", 5660, "28d", "2026-11-26"),
        row("search_console", "search_impressions_28d", 176000, "28d", "2026-11-26"),
        row("search_console", "average_position_28d", 14.2, "28d", "2026-11-26"),
      ],
    });
    const ev = (args: Record<string, unknown>) => body(answerSource("analytics", "query_events", args, w));
    expect(ev({ event: "$pageview", from: "2026-11-26", to: "2026-11-26" }).total_events).toBe(832);
    expect(ev({ event: "user_signed_up", from: "2026-10-30", to: "2026-11-26" }).total_events).toBe(110);
    expect(ev({ event: "user_signed_up", from: "2026-10-30", to: "2026-11-26", breakdown: "$referring_domain" }).rows.reduce((a: number, r: { events: number }) => a + r.events, 0)).toBe(110);
    // With an interval each day reads its own value: here only the 1d day and the 28d spread.
    expect(ev({ event: "user_signed_up", from: "2026-11-26", to: "2026-11-26", interval: "day" }).total_events).toBe(4);
    const q = body(answerSource("search-console", "get_queries", { from: "2026-10-30", to: "2026-11-26" }, w)).rows as { clicks: number; impressions: number; position: number }[];
    expect(q.reduce((a, r) => a + r.clicks, 0)).toBe(5660);
    expect(q.reduce((a, r) => a + r.impressions, 0)).toBe(176000);
    const avg = q.reduce((a, r) => a + r.position * r.impressions, 0) / 176000;
    expect(Math.abs(avg - 14.2)).toBeLessThan(0.1);
    expect(body(answerSource("search-console", "get_queries", { from: "2026-11-27", to: "2026-11-27" }, w)).rows).toEqual([]);
  });

  it("computes funnels and UTM page results in the interface's shapes", () => {
    const w = ws();
    const f = body(answerSource("analytics", "funnel", { steps: ["$pageview", "user_signed_up", "activated"], from: "2026-11-01", to: "2026-11-26" }, w));
    expect(f.steps[0]).toMatchObject({ from_previous: 1, from_first: 1 });
    expect(f.steps[2].users).toBeLessThanOrEqual(f.steps[1].users);
    expect(answerSource("analytics", "funnel", { steps: ["a"], from: "2026-11-01", to: "2026-11-02" }, w).isError).toBe(true);
    const utm = body(answerSource("analytics", "page_results_by_utm", { from: "2026-11-20", to: "2026-11-26", goal_event: "user_signed_up", utm_source: "newsletter" }, w));
    expect(utm.rows.length).toBeGreaterThan(0);
    expect(utm.rows.every((r: { utm_source: string }) => r.utm_source === "newsletter")).toBe(true);
    expect(body(answerSource("analytics", "page_results_by_utm", { from: "2026-11-20", to: "2026-11-26" }, w)).rows[0].goal_events).toBeNull();
  });

  it("answers search console queries, pages and positions from the clicks history", () => {
    const w = ws();
    // A 28-day range ending on a search_clicks_28d capture day totals that snapshot.
    const q = body(answerSource("search-console", "get_queries", { site: "sc-domain:relaywire.dev", from: "2026-10-27", to: "2026-11-23" }, w));
    const clicks = w.metrics.find((m) => m["metric"] === "search_clicks_28d" && String(m["captured_at"]).startsWith("2026-11-23"))?.["value"] as number;
    const listed = q.rows.reduce((a: number, r: { clicks: number }) => a + r.clicks, 0);
    expect(listed).toBe(clicks);
    const pageTotal = body(answerSource("search-console", "get_pages", { from: "2026-10-27", to: "2026-11-23" }, w)).rows.reduce((a: number, r: { clicks: number }) => a + r.clicks, 0);
    expect(pageTotal).toBe(clicks);
    // A shorter range takes each day's share of the 28-day snapshot that covers it.
    const week = body(answerSource("search-console", "get_queries", { from: "2026-11-17", to: "2026-11-23" }, w)).rows.reduce((a: number, r: { clicks: number }) => a + r.clicks, 0);
    expect(week).toBe([17, 18, 19, 20, 21, 22, 23].reduce((a, d) => a + (dailyValue(w, "search_console", "search_clicks", Date.parse(`2026-11-${d}T00:00:00Z`)) ?? 0), 0));
    expect(Math.abs(week - Math.round(clicks / 4))).toBeLessThanOrEqual(7);
    expect(q.rows[0]).toMatchObject({ query: "relaywire" });
    expect(q.rows.every((r: { ctr: number; position: number }) => r.ctr > 0 && r.ctr < 1 && r.position >= 1)).toBe(true);
    const pages = body(answerSource("search-console", "get_pages", { from: "2026-11-17", to: "2026-11-23", limit: 2 }, w));
    expect(pages.rows).toHaveLength(2);
    expect(pages.rows[0].page).toMatch(/^https:\/\/relaywire\.dev\//);
    const pos = body(answerSource("search-console", "get_positions", { from: "2026-11-17", to: "2026-11-23", queries: ["webhook retries", "unknown query"] }, w));
    expect(pos.rows.map((r: { query: string }) => r.query)).toEqual(["webhook retries"]);
    expect(answerSource("search-console", "get_queries", { site: "sc-domain:other.dev", from: "2026-11-17", to: "2026-11-23" }, w).isError).toBe(true);
    expect(answerSource("search-console", "get_queries", { from: "nope", to: "2026-11-23" }, w)).toMatchObject({ isError: true, body: { status: 400 } });
    expect(answerSource("search-console", "nope", {}, w).isError).toBe(true);
  });

  it("connects a source when the skill declares it and the prompt does not rule it out", () => {
    const c = (prompt: string) => ({ id: 1, prompt, expected_output: "", assertions: [], files: [] });
    const adapters = skillAdapters('---\nmetadata:\n  artemis-adapters: "analytics, search-console (optional), crm (optional)"\n---');
    expect(adapters).toEqual(["analytics", "search-console", "crm"]);
    expect(wantsSource("analytics", adapters, c("Run the daily review."), null)).toBe(true);
    expect(wantsSource("analytics", ["crm"], c("Run it."), null)).toBe(false);
    expect(promptRulesOut("analytics", "We have no analytics yet.")).toBe(true);
    expect(promptRulesOut("analytics", "PostHog isn't connected.")).toBe(true);
    expect(promptRulesOut("search-console", "Search Console is missing.")).toBe(true);
    expect(promptRulesOut("analytics", "Our CRM isn't connected and signups doubled.")).toBe(false);
    expect(wantsSource("analytics", adapters, c("Run it."), { data: { integrations: { analytics: null } }, synth: false })).toBe(false);
    expect(wantsSource("search-console", [], c("Run it."), { data: {}, synth: false, sources: { "search-console": true } })).toBe(true);
    const base = loadFixtureWorkspace(FIXTURE_WORKSPACE);
    const off = buildEvalWorkspace({ base, shippedRubrics: [], synth: null, overlay: null, treg: false, sources: { analytics: false, "search-console": true } });
    expect(off.integrations).not.toHaveProperty("analytics");
    expect(off.integrations["search_console"]).toEqual(base.integrations["search_console"]);
    const empty = buildEvalWorkspace({ base: { ...base, integrations: {} }, shippedRubrics: [], synth: null, overlay: null, treg: false, sources: { analytics: true } });
    expect(empty.integrations["analytics"]).toMatchObject({ tool: "posthog" });
  });
});
