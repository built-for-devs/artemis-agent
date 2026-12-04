// Drives every fake Quiver tool through a happy path and its documented refusals, the way the
// plugin skills call them, so the fake keeps matching Quiver Hosted's contracts.
import { describe, expect, it } from "vitest";
import { FakeQuiver, loadFixtureWorkspace } from "../src/eval/fake-quiver.ts";
import { FIXTURE_WORKSPACE } from "./helpers.ts";

type Step = [tool: string, args: Record<string, unknown>, expect: RegExp | ((body: any) => void)];

function fake(): FakeQuiver {
  return new FakeQuiver(loadFixtureWorkspace(FIXTURE_WORKSPACE), { now: () => new Date("2026-11-27T09:00:00Z") });
}

async function run(f: FakeQuiver, steps: Step[]): Promise<void> {
  for (const [tool, args, check] of steps) {
    const res = await f.callTool(tool, args);
    if (check instanceof RegExp) {
      expect(res.text, `${tool} ${JSON.stringify(args)}`).toMatch(check);
      continue;
    }
    expect(res.isError, `${tool} ${JSON.stringify(args)}: ${res.text}`).toBe(false);
    let body: unknown = res.text;
    try {
      body = JSON.parse(res.text);
    } catch {
      // text result
    }
    check(body);
  }
}

describe("fake Quiver library tools", () => {
  it("context: propose, refuse, apply and restore", async () => {
    await run(fake(), [
      ["get_audience", {}, (b) => expect(b).toHaveLength(5)],
      ["propose_context_update", { proposals: [{ field: "nope", rationale: "r" }] }, /Invalid context field/],
      ["propose_context_update", { proposals: [{ field: "productCategory", op: "correct", value: "x", rationale: "r" }] }, /No proposal was created/],
      ["propose_context_update", { proposals: [{ field: "customerLanguage", op: "add", items: [{ quote: "q", source: "s" }], rationale: "r" }, { field: "brandVoice", op: "correct", value: "v", rationale: "r" }], source_note: "test" }, /Proposal created \(log ID: plog_\d+\)[\s\S]*Not proposed/],
      ["list_proposals", {}, (b) => expect(b.length).toBe(2)],
      ["list_proposals", { status: "all" }, (b) => expect(b.length).toBe(3)],
      ["apply_context_update", { updates: { brandVoice: "Calm." }, change_summary: "test" }, (b) => expect(b).toMatchObject({ version: 7, isActive: true })],
      ["get_context", {}, (b) => expect(b.brandVoice).toBe("Calm.")],
      ["restore_context_version", { version_id: "ctx_v1" }, (b) => expect(b.version).toBe(8)],
      ["restore_context_version", { version_id: "nope" }, /not found/],
    ]);
    const empty = new FakeQuiver({ ...loadFixtureWorkspace(FIXTURE_WORKSPACE), context: {} });
    expect((await empty.callTool("get_context", {})).text).toMatch(/No active context version/);
  });

  it("research: list, filter, save, update and delete", async () => {
    await run(fake(), [
      ["list_research_entries", {}, (b) => expect(b[0]).toHaveProperty("_count.quotes")],
      ["list_research_entries", { source_type: "interview", stage: "never_converted", theme: "competitor_mention", segment: "platform", product_signal: false, limit: 5 }, (b) => expect(b.map((r: any) => r.id)).toEqual(["r_4"])],
      ["list_research_entries", { campaign_name: "Replay" }, (b) => expect(b.map((r: any) => r.id)).toEqual(["r_8"])],
      ["list_research_entries", { campaign_name: "nope" }, /No campaign found matching/],
      ["get_research_entry", { id: "r_1" }, (b) => expect(b.quotes).toHaveLength(2)],
      ["get_research_entry", { title: "win-loss" }, /Found 3 entries/],
      ["get_research_entry", { title: "Kestrel" }, (b) => expect(b.id).toBe("r_4")],
      ["get_research_entry", { title: "zzz" }, /No research entry found/],
      ["get_research_entry", {}, /Either id or title/],
      ["save_research_entry", { title: "t", source_type: "podcast", raw_notes: "n" }, /Invalid source_type/],
      ["save_research_entry", { title: "t", source_type: "call", raw_notes: "n", contact_stage: "lead" }, /Invalid contact_stage/],
      ["save_research_entry", { title: "Proposal payload", source_type: "other", raw_notes: "{}", campaign_name: "Replay" }, (b) => expect(b).toMatchObject({ processing: true })],
      ["list_quotes", { theme: "messaging", featured_only: true }, (b) => expect(b.map((q: any) => q.id)).toEqual(["q_1"])],
      ["list_quotes", { segment: "backend" }, (b) => expect(b.length).toBe(2)],
      ["get_linear_payload", { entry_id: "r_9" }, (b) => expect(b.title).toMatch(/Research Signal/)],
      ["get_linear_payload", { entry_id: "r_1" }, /does not have a product signal/],
      ["update_research_entry", { id: "r_7", sentiment: "angry" }, /Invalid sentiment/],
      ["update_research_entry", { id: "r_7", sentiment: "negative", product_note: "wording" }, (b) => expect(b.sentimentLocked).toBe(true)],
      ["update_quote", { quote_id: "q_8", theme: "pricing" }, (b) => expect(b.theme).toBe("pricing")],
      ["update_quote", { quote_id: "q_8", theme: "nope" }, /Invalid theme/],
      ["update_quote", { quote_id: "zz" }, /not found/],
      ["delete_quote", { quote_id: "q_9" }, /Deleted quote/],
      ["delete_quote", { quote_id: "q_9" }, /not found/],
      ["delete_research_entry", { id: "r_7" }, /Deleted research entry .* and 1 associated quote\./],
      ["delete_research_entry", { id: "r_7" }, /not found/],
    ]);
  });

  it("artifacts and rubrics: list, get, save, score, archive, delete", async () => {
    await run(fake(), [
      ["list_artifacts", {}, (b) => expect(b).toHaveLength(12)],
      ["list_artifacts", { type: "rubric" }, (b) => expect(b[0].title).toMatch(/Rubric: content-strategy/)],
      ["list_artifacts", { status: "live", campaign_name: "Hookstack" }, (b) => expect(b.map((a: any) => a.id)).toEqual(["art_202"])],
      ["get_artifact", {}, /Provide either artifact_id or title/],
      ["get_artifact", { artifact_id: "nope" }, /No artifact found with ID/],
      ["get_artifact", { title: "battlecard" }, /Found 3 artifacts/],
      ["get_artifact", { title: "zzz" }, /No artifact found matching/],
      ["get_artifact", { title: "H2 2026" }, (b) => expect(b.campaign.name).toBe("Unassigned")],
      ["save_artifact", { title: "Rubric: sdk-reference", type: "rubric", content: "not json" }, /A rubric body is JSON/],
      ["save_artifact", { title: "Rubric: sdk-reference", type: "rubric", content: "{\"output_type\":\"sdk-reference\"}" }, /dimensions needs at least one/],
      ["save_artifact", { title: "Rubric: sdk-reference", type: "rubric", content: JSON.stringify({ output_type: "sdk-reference", audience: "backend-leads", dimensions: [{ name: "Accuracy", scored: "s", guide: { "0": "a", "2": "b", "4": "c", "5": "d" } }], high: 8, low: 5 }) }, (b) => expect(b.type).toBe("rubric")],
      ["get_rubric", { output_type: "sdk-reference", audience: "backend-leads" }, (b) => expect(b.match).toBe("audience")],
      ["get_rubric", { output_type: "sdk-reference", audience: "developer-advocates" }, (b) => expect(b.match).toBe("other_audience")],
      ["get_rubric", { output_type: "content-strategy", audience: "backend-leads" }, (b) => expect(b.match).toBe("general")],
      ["save_artifact", { title: "Context health: 2026-11-27", type: "other", content: "# report", campaign_name: "Replay", tags: ["health"], skill_used: "artemis:context-health" }, (b) => expect(b.status).toBe("draft")],
      ["save_artifact", { title: "x", type: "memo", content: "y" }, /type/],
      ["update_artifact", { artifact_id: "art_101", content: "new", score: { value: 8, max: 10, rubric_output_type: "content-draft" }, campaign_name: "Replay" }, (b) => expect(b).toMatchObject({ version: 2, campaignId: "cmp_replay" })],
      ["update_artifact", { artifact_id: "nope" }, /No artifact found/],
      ["update_artifact_status", { artifact_id: "art_101", status: "approved" }, (b) => expect(b.status).toBe("approved")],
      ["archive_artifact", { artifact_id: "art_204" }, /Archived artifact 'Hookstack battlecard \(copy\)'/],
      ["archive_artifact", { artifact_id: "art_640" }, /Artifact art_640 not found/],
      ["delete_artifact", { artifact_id: "art_207" }, /Deleted artifact/],
      ["delete_artifact", { artifact_id: "art_207" }, /not found/],
    ]);
  });

  it("competitors, sessions and integrations", async () => {
    await run(fake(), [
      ["list_competitors", {}, (b) => expect(b.competitors).toHaveLength(5)],
      ["get_competitor", { competitor_id: "c_1" }, (b) => expect(b.name).toBe("Hookstack")],
      ["get_competitor", { competitor_id: "zz" }, /Competitor not found/],
      ["add_competitor", { name: "Hooky", homepage_url: "http://hooky.example" }, /public https URL/],
      ["add_competitor", { name: "Hooky", homepage_url: "https://hooky.example" }, /Now watching Hooky .* across 2 surfaces/],
      ["update_competitor", { competitor_id: "c_1" }, /Nothing to change/],
      ["update_competitor", { competitor_id: "c_1", name: "Hookstack Inc", homepage_url: "https://hookstack.example", is_active: false, pages: [{ surface: "pricing", url: "https://hookstack.example/pricing" }] }, /Updated Hookstack Inc .* 1 page/],
      ["remove_competitor", { competitor_id: "c_6" }, /No longer watching Signalbox/],
      ["run_competitor_scan", {}, /Nothing is due/],
      ["get_competitive_intel", {}, (b) => expect(b.cadence).toBe("weekly")],
      ["set_competitive_intel", { cadence: "off" }, /now off/],
      ["set_competitive_intel", { cadence: "weekly" }, /Only an admin/],
      ["list_sessions", { mode: "feedback" }, (b) => expect(b).toHaveLength(2)],
      ["get_session", { session_id: "ses_1" }, (b) => expect(b.messages).toHaveLength(2)],
      ["get_session", { session_id: "zz" }, /No session found/],
      ["delete_session", { session_id: "ses_3" }, /Deleted session 'Strategy: H2 plan'/],
      ["delete_session", { session_id: "ses_3" }, /not found/],
      ["get_integrations", { category: "crm" }, (b) => expect(b).toMatchObject({ configured: true, tool: "attio" })],
      ["get_integrations", { category: "email" }, (b) => expect(b).toEqual({ category: "email", configured: false })],
      ["set_integrations", { category: "email" }, /Provide tool, or remove: true/],
      ["set_integrations", { category: "email", tool: "resend", fields: { from: "hi@relaywire.dev" } }, (b) => expect(b.email.tool).toBe("resend")],
      ["set_integrations", { category: "crm", remove: true }, (b) => expect(b.crm).toBeUndefined()],
      ["get_integrations", {}, (b) => expect(Object.keys(b)).toContain("email")],
    ]);
  });
});

describe("fake Quiver work tools", () => {
  it("content: save, update, distribute, log metrics, archive, delete", async () => {
    await run(fake(), [
      ["list_content", { status: "published", content_type: "blog_post", campaign_name: "Incident" }, (b) => expect(b.map((p: any) => p.id)).toEqual(["cnt_3", "cnt_2", "cnt_1"])],
      ["list_content", { limit: 2 }, (b) => expect(b[0].performance_signal).toBe("no_data")],
      ["get_content", { title: "Calendar slot" }, /Found 2 content pieces/],
      ["get_content", { title: "zzz" }, /No content found/],
      ["get_content", {}, /Content piece not found/],
      ["get_content", { content_id: "cnt_6" }, (b) => expect(b.campaign.name).toBe("Q4 Replay API launch")],
      ["save_content", { title: "Replay in practice", body: "b", content_type: "tweet" }, /Invalid content_type/],
      ["save_content", { title: "Replay in practice", body: "b", tags: ["backend-leads"], campaign_name: "Replay" }, (b) => expect(b).toMatchObject({ status: "draft", slug: "replay-in-practice", public_api_url: "/api/public/content/replay-in-practice" })],
      ["update_content", { slug: "replay-in-practice", content_type: "tweet" }, /Invalid content_type/],
      ["update_content", { slug: "replay-in-practice", title: "Replay, in practice", new_slug: "replay-practice", published_at: "2026-12-04T09:00:00Z" }, (b) => expect(b.slug).toBe("replay-practice")],
      ["add_distribution", { slug: "replay-practice", channel: "mastodon", url: "https://x" }, /Invalid channel/],
      ["add_distribution", { slug: "replay-practice", channel: "linkedin" }, /needs the URL/],
      ["add_distribution", { slug: "replay-practice", channel: "linkedin", url: "https://linkedin.example/p/1" }, (b) => expect(b.channel).toBe("linkedin")],
      ["log_content_metrics", { slug: "replay-practice", pageviews: 10, signups: 1 }, (b) => expect(b.pageviews).toBe(10)],
      ["get_content_metrics", { slug: "webhook-ordering" }, (b) => expect(b.trend).toBe("declining")],
      ["get_content_metrics", { slug: "retry-storms-backoff" }, (b) => expect(b.trend).toBe("flat")],
      ["get_content_metrics", { slug: "replay-practice" }, (b) => expect(b.trend).toBe("insufficient_data")],
      ["get_content_calendar", {}, (b) => expect(b.from).toBe("2026-11-01")],
      ["get_content_calendar", { from: "soon" }, /Invalid date format/],
      ["archive_content", { slug: "newsletter-december" }, /Archived content piece 'Newsletter: December'/],
      ["delete_content", { content_id: "cnt_7" }, /Deleted content piece/],
    ]);
  });

  it("campaigns, tasks and performance", async () => {
    await run(fake(), [
      ["list_campaigns", {}, (b) => expect(b).toHaveLength(3)],
      ["list_campaigns", { status: "all" }, (b) => expect(b).toHaveLength(4)],
      ["get_campaign", {}, /Provide either campaign_id or name/],
      ["get_campaign", { campaign_id: "zz" }, /No campaign found with ID 'zz'. Active campaigns:/],
      ["get_campaign", { name: "zzz" }, /No campaign found matching/],
      ["get_campaign", { name: "a" }, /Found \d campaigns matching 'a'/],
      ["get_campaign", { campaign_id: "cmp_hookstack" }, (b) => expect(b.performanceLogs).toHaveLength(1)],
      ["create_campaign", { name: "Launch recovery", channels: ["email"], priority: "high", start_date: "2026-12-01" }, (b) => expect(b).toMatchObject({ status: "planning", priority: "high" })],
      ["update_campaign", { campaign_id: "cmp_replay", goal: "250 sign-ups" }, (b) => expect(b.goal).toBe("250 sign-ups")],
      ["update_campaign_status", { campaign_id: "cmp_replay", status: "paused" }, (b) => expect(b.status).toBe("paused")],
      ["delete_campaign", { campaign_id: "cmp_replay" }, /campaign_not_empty/],
      ["delete_campaign", { campaign_id: "zz" }, /not found/],
      ["list_tasks", {}, (b) => expect(b.map((t: any) => t.id)).toEqual(["task_1", "task_2", "task_3", "task_4"])],
      ["list_tasks", { include_closed: true, due_before: "2026-11-26" }, (b) => expect(b.map((t: any) => t.id)).toEqual(["task_1", "task_4", "task_5"])],
      ["list_tasks", { status: "review", campaign_name: "Incident" }, (b) => expect(b[0].links.campaign).toBe("Incident-season content")],
      ["list_tasks", { artifact_id: "art_102", research_entry_id: "x" }, (b) => expect(b).toEqual([])],
      ["create_task", { title: "Source the 10x claim", priority: "high", due_date: "2026-12-05", research_entry_id: "r_2", campaign_name: "Replay" }, (b) => expect(b).toMatchObject({ status: "todo", dueDate: "2026-12-05T23:59:59.999Z", links: { researchEntry: "Status page export, last 90 days" } })],
      ["update_task", {}, /Provide task_id or task_title/],
      ["update_task", { task_title: "partner newsletters", status: "done" }, /cannot set a task to 'done'/],
      ["update_task", { task_title: "partner newsletters", status: "review", due_date: null, description: null }, (b) => expect(b).toMatchObject({ status: "review", dueDate: null })],
      ["update_task", { task_id: "zz" }, /Task 'zz' not found/],
      ["submit_task_for_review", { task_id: "task_1", note: "Timed at 9 minutes." }, (b) => expect(b.description).toMatch(/Timed at 9 minutes/)],
      ["submit_task_for_review", { task_id: "task_1" }, (b) => expect(b._alreadyInReview).toBe(true)],
      ["submit_task_for_review", { task_id: "task_5" }, (b) => expect(b._alreadyDone).toBe(true)],
      ["delete_task", { task_id: "task_5" }, (b) => expect(b).toEqual({ id: "task_5", deleted: true })],
      ["log_performance", { metrics: { signups: 50 } }, /At least one of/],
      ["log_performance", { artifact_title: "Replay API launch kit", metrics: { signups: 50, target: 500 }, what_didnt: "Small list" }, (b) => expect(b.proposed_context_updates).toEqual([])],
      ["get_performance_log", { campaign_name: "Replay" }, (b) => expect(b.length).toBe(2)],
      ["get_performance_log", { artifact_id: "art_206", limit: 1 }, (b) => expect(b).toHaveLength(1)],
      ["get_close_the_loop_queue", {}, (b) => expect(b.map((r: any) => r.artifact_id)).toEqual(expect.arrayContaining(["art_201", "art_205"]))],
      ["get_close_the_loop_queue", { overdue_only: true }, (b) => expect(b.every((r: any) => r.days_overdue > 0)).toBe(true)],
      ["action_proposal", { log_id: "plog_3", action: "approved" }, (b) => expect(b).toMatchObject({ success: true, proposal_status: "approved" })],
      ["action_proposal", { log_id: "zz", action: "rejected" }, /No proposal log/],
    ]);
  });

  it("dashboard, this week, memory, metrics, visibility and AEO", async () => {
    await run(fake(), [
      ["get_dashboard_summary", {}, (b) => expect(b).toMatchObject({ context_version: 6, active_campaigns: 3, pending_proposals: 1 })],
      ["get_this_week", {}, (b) => expect(b.needs_you.overdueTasks.items.map((t: any) => t.id)).toEqual(["task_1"])],
      ["get_this_week", { from: "x" }, /ISO timestamps/],
      ["get_this_week", { from: "2026-11-30T00:00:00Z", to: "2026-11-29T00:00:00Z" }, /to must be after from/],
      ["remember", { fact: "Send drafts as plain text.", scope: "me", source: "artemis:memory" }, (b) => expect(b.created).toBe(true)],
      ["remember", { fact: "send drafts as  plain text.", scope: "me" }, (b) => expect(b.created).toBe(false)],
      ["remember", { fact: "We never post on Fridays.", scope: "workspace", tags: ["social"] }, (b) => expect(b.scope).toBe("workspace")],
      ["recall", { query: "zzz", scope: "workspace" }, (b) => expect(b).toEqual([])],
      ["list_memories", { scope: "workspace", filter: { status: "retired" } }, (b) => expect(b.map((m: any) => m.id)).toEqual(["mem_9"])],
      ["list_memories", { scope: "workspace", filter: { tag: "social", text: "fridays" } }, (b) => expect(b).toHaveLength(1)],
      ["forget", { id: "zz" }, /No me memory 'zz'/],
      ["groom", {}, (b) => expect(b.merged).toBe(0)],
      ["record_metrics", { rows: [{ source: "analytics", metric: "signups_7d", value: 40, captured_at: "2026-11-23T09:00:00.000Z" }, { source: "crm", metric: "deals_7d", value: 1 }] }, (b) => expect(b).toEqual({ recorded: 2 })],
      ["record_metrics", { rows: [{ source: "tiktok", metric: "x", value: 1 }] }, /source/],
      ["get_metrics", { source: "analytics", metric: "signups_7d", since: "2026-11-20T00:00:00Z" }, (b) => expect(b.map((m: any) => m.value)).toEqual([40])],
      ["record_visibility_run", { set: "webhook-delivery", answers: [{ prompt: "how to replay webhooks after an outage", group: "problem_aware", engine: "chatgpt", mentioned: false, competitors_named: [{ name: "Hookstack" }] }, { prompt: "what is Relaywire", group: "branded", engine: "claude", mentioned: true, cited: true, position: "first", framing: "recommended" }, { prompt: "x", group: "comparison", engine: "gemini", outcome: "no_answer" }] }, (b) => expect(b).toMatchObject({ score: 50, prompts_run: 3, prompts_answered: 2, gaps: 1 })],
      ["get_visibility_history", { set: "webhook-delivery", runs: 2 }, (b) => expect(b.runs[0].score).toBe(50)],
      ["record_aeo_audit", { site: "not a url", checks: [{ number: 1, name: "robots", pass: true }] }, /public http\(s\) URL/],
      ["record_aeo_audit", { site: "https://relaywire.dev/docs", checks: [{ number: 2, name: "llms.txt present", pass: true, evidence: "200" }] }, (b) => expect(b.changed_since_last).toEqual([{ number: 2, name: "llms.txt present", now: "pass" }])],
      ["get_aeo_history", { site: "https://relaywire.dev" }, (b) => expect(b).toHaveLength(2)],
      ["get_aeo_history", { site: "nope" }, /public http\(s\) URL/],
    ]);
  });

  it("decisions, runs and the agent key", async () => {
    const f = fake();
    await run(f, [
      ["create_decision", { question: "Publish?", idempotency_key: "k1", action: { skill: "content-publish" } }, (b) => expect(b).toMatchObject({ type: "yes_no", status: "pending", created: true })],
      ["create_decision", { question: "Publish?", idempotency_key: "k1" }, (b) => expect(b.created).toBe(false)],
      ["get_decision", { id: "dec_801" }, (b) => expect(b.comments).toEqual([])],
      ["get_decision", { id: "zz" }, /Decision 'zz' not found/],
      ["answer_decision", { id: "dec_801", answer: { choice: "maybe" } }, /choice one of/],
      ["answer_decision", { id: "dec_801", answer: { choice: "yes_with_changes" } }, /needs a note/],
      ["answer_decision", { id: "dec_801", answer: { choice: "pick", text: "a" } }, /Answer yes or no/],
      ["answer_decision", { id: "dec_803", answer: { choice: "text" } }, /choice "text" and the reply/],
      ["answer_decision", { id: "dec_803", answer: { choice: "text", text: "Q4" } }, (b) => expect(b.answer).toEqual({ choice: "text", text: "Q4" })],
      ["answer_decision", { id: "dec_803", answer: { choice: "text", text: "Q4" } }, /already answered/],
      ["comment_decision", { id: "dec_804", body: "Drop the duplicate only" }, (b) => expect(b).toMatchObject({ status: "answered", answered_by_comment: true })],
      ["complete_decision", { id: "dec_805", error: "No social adapter connected" }, (b) => expect(b.status).toBe("failed")],
      ["complete_decision", { id: "dec_805" }, /already failed/],
      ["get_notification_settings", {}, (b) => expect(b.configured).toBe(false)],
      ["set_notification_settings", { webhook_url: "http://hooks.slack.example/x" }, /must be https/],
      ["set_notification_settings", { webhook_url: "https://hooks.slack.example/x", mode: "batched" }, (b) => expect(b).toEqual({ configured: true, mode: "batched", hint: "hooks.slack.example" })],
      ["set_notification_settings", { remove: true }, (b) => expect(b.configured).toBe(false)],
      ["list_jobs", {}, (b) => expect(b.find((j: any) => j.job === "support-digest").last_run.summary.headline).toMatch(/3 tickets/)],
      ["list_runs", { job: "competitor-watch", status: "failed" }, (b) => expect(b[0].failed_step).toBe("fetch eventgate pricing")],
      ["pause_job", { job: "weekly-report", reason: "auth attio" }, (b) => expect(b.paused).toBe(true)],
      ["run_started", { job: "weekly-report", host: "runner", timeout_sec: 600 }, (b) => expect(b).toMatchObject({ refused: true, reason: "paused" })],
      // Only a runner run is locked or refused; a claude-app run of a paused job is just recorded.
      ["run_started", { job: "weekly-report", timeout_sec: 600 }, (b) => expect(b).toMatchObject({ host: "claude-app" })],
      ["resume_job", { job: "weekly-report" }, (b) => expect(b.paused).toBe(false)],
      ["run_started", { job: "Weekly Report", timeout_sec: 600 }, /lowercase slug/],
      ["mark_seen", { source: "BAD SOURCE", keys: ["a"] }, /lowercase slug/],
      ["mark_seen", { source: "github:o/r", keys: ["a", "a", "b"] }, (b) => expect(b).toEqual({ source: "github:o/r", added: 2, already_seen: 0 })],
      ["mark_seen", { source: "github:o/r", keys: ["b", "c"] }, (b) => expect(b).toMatchObject({ added: 1, already_seen: 1 })],
      ["spend", { period: "year" }, /expected one of/],
    ]);
    const agent = new FakeQuiver({ ...loadFixtureWorkspace(FIXTURE_WORKSPACE), settings: { agentKey: true } });
    await run(agent, [
      ["recall", { query: "drafts", scope: "me" }, /Scope "me" needs a person/],
      ["forget", { id: "mem_5" }, /agent key cannot forget a workspace memory/],
      ["answer_decision", { id: "dec_801", answer: { choice: "yes" } }, /agent key cannot answer/],
      ["comment_decision", { id: "dec_801", body: "note" }, (b) => expect(b.answered_by_comment).toBe(false)],
    ]);
  });
});
