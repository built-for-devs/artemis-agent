// Fake Quiver tools for the workspace's work: content, campaigns, tasks, performance logs and
// context proposals, the dashboard and this-week views, memory, metrics and AI visibility.
// Arguments and results follow Quiver Hosted's mcp/tools/{content,campaigns,tasks,performance,
// workspace,memory,metrics,ai-visibility}.ts.
import { z } from "zod";
import { campaignRef, resolveCampaignId, visibilitySets } from "./fake-quiver-library.ts";
import { contains, fail, iso, type Row, type StoreCtx, type ToolSpec } from "./fake-quiver-types.ts";
import { personOf } from "./fake-quiver-workspace.ts";

const opt = () => z.string().optional();
const num = () => z.number().optional();
const CONTENT_TYPES = ["blog_post", "case_study", "landing_page", "changelog", "newsletter", "social_thread", "video_script", "doc", "other"];
const CHANNELS = ["website", "dev_to", "hashnode", "medium", "newsletter", "linkedin", "twitter", "youtube", "other"];
const TASK_STATUSES = ["todo", "in_progress", "review", "done", "canceled"] as const;
const METRIC_SOURCES = ["analytics", "search_console", "social", "crm", "email", "visibility", "custom"] as const;
const DAY = 86_400_000;

const snapshotsOf = (p: Row): Row[] => (Array.isArray(p["metricSnapshots"]) ? (p["metricSnapshots"] as Row[]) : []).sort((a, b) => iso(b["snapshotDate"]).localeCompare(iso(a["snapshotDate"])));

export function performanceSignal(snapshots: Row[]): string {
  if (snapshots.length === 0) return "no_data";
  if (snapshots.length < 3) return "logging";
  const pv = snapshots.filter((s) => typeof s["pageviews"] === "number").map((s) => s["pageviews"] as number);
  if (pv.length === 0) return "logging";
  const avg = pv.reduce((a, b) => a + b, 0) / pv.length;
  if (avg === 0) return "logging";
  return pv[0]! >= avg ? "strong" : pv[0]! < avg * 0.5 ? "weak" : "logging";
}

function contentTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const resolve = (id?: string, slug?: string, title?: string): Row => {
    if (id) return ctx.ws.content.find((p) => p["id"] === id) ?? fail("Content piece not found. Provide content_id, slug, or title.");
    if (slug) return ctx.ws.content.find((p) => p["slug"] === slug) ?? fail("Content piece not found. Provide content_id, slug, or title.");
    if (title) {
      const hits = ctx.ws.content.filter((p) => contains(p["title"], title));
      if (hits.length === 0) fail(`No content found matching '${title}'.`);
      if (hits.length > 1) fail(`Found ${hits.length} content pieces matching '${title}': ${hits.map((p) => `${String(p["title"])} (${String(p["id"])})`).join(", ")}. Provide the content_id.`);
      return hits[0]!;
    }
    return fail("Content piece not found. Provide content_id, slug, or title.");
  };
  const detail = (p: Row): Row => ({ ...p, campaign: campaignRef(ctx, p["campaignId"]), distributions: p["distributions"] ?? [], metricSnapshots: snapshotsOf(p) });
  const ref = { content_id: opt(), slug: opt() };
  const fields = { excerpt: opt(), meta_title: opt(), meta_description: opt(), target_keyword: opt(), secondary_keywords: z.array(z.string()).optional(), tags: z.array(z.string()).optional(), author: opt(), canonical_url: opt(), og_title: opt(), og_description: opt(), og_image_url: opt(), campaign_id: opt(), campaign_name: opt() };
  const colOf: Record<string, string> = { title: "title", body: "body", content_type: "contentType", excerpt: "excerpt", meta_title: "metaTitle", meta_description: "metaDescription", target_keyword: "targetKeyword", secondary_keywords: "secondaryKeywords", tags: "tags", author: "author", canonical_url: "canonicalUrl", og_title: "ogTitle", og_description: "ogDescription", og_image_url: "ogImageUrl" };
  const slugify = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
  return {
    list_content: {
      description: "List content pieces with optional filters for status, content type, campaign, and limit.",
      input: z.object({ status: opt(), content_type: opt(), campaign_id: opt(), campaign_name: opt(), limit: z.number().optional().default(20) }),
      handler: (a) => {
        const campaignId = resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]);
        return ctx.ws.content
          .filter((p) => (!a["status"] || p["status"] === a["status"]) && (!a["content_type"] || p["contentType"] === a["content_type"]) && (!campaignId || p["campaignId"] === campaignId))
          .sort((x, y) => iso(y["createdAt"]).localeCompare(iso(x["createdAt"])))
          .slice(0, Number(a["limit"] ?? 20))
          .map((p) => ({ id: p["id"], title: p["title"], slug: p["slug"], content_type: p["contentType"], status: p["status"], published_at: p["publishedAt"] ?? null, target_keyword: p["targetKeyword"] ?? null, campaign: campaignRef(ctx, p["campaignId"])?.["name"] ?? null, distribution_count: Array.isArray(p["distributions"]) ? (p["distributions"] as unknown[]).length : 0, performance_signal: performanceSignal(snapshotsOf(p)) }));
      },
    },
    get_content: {
      description: "Get full details for a content piece by ID, slug, or title partial match.",
      input: z.object({ ...ref, title: opt() }),
      handler: (a) => detail(resolve(a["content_id"], a["slug"], a["title"])),
    },
    save_content: {
      description: "Create a new content piece. The piece is always saved as a draft and is never publicly visible: promoting it to published is done by a person in the Quiver app. Returns the created piece with its public API URL.",
      input: z.object({ title: z.string(), body: z.string(), content_type: z.string().optional().default("blog_post"), slug: opt(), ...fields }),
      handler: (a) => {
        ctx.write("save_content", a);
        const type = String(a["content_type"] ?? "blog_post");
        if (!CONTENT_TYPES.includes(type)) fail(`Invalid content_type '${type}'. Valid values: ${CONTENT_TYPES.join(", ")}`);
        const now = ctx.now().toISOString();
        const row: Row = { id: ctx.id("cnt"), slug: a["slug"] ?? slugify(String(a["title"])), status: "draft", contentType: type, publishedAt: null, campaignId: resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]) ?? null, contextVersionId: ctx.ws.context["id"] ?? null, createdBy: "mcp", createdAt: now, updatedAt: now, distributions: [], metricSnapshots: [] };
        for (const [k, col] of Object.entries(colOf)) if (a[k] !== undefined && k !== "content_type") row[col] = a[k];
        ctx.ws.content.push(row);
        const { distributions: _d, metricSnapshots: _m, ...piece } = row;
        return { ...piece, public_api_url: `/api/public/content/${String(row["slug"])}` };
      },
    },
    update_content: {
      description: "Update fields on an existing content piece. The piece's status cannot be changed here: promoting a piece to published — or taking it back down — is done by a person in the Quiver app.",
      input: z.object({ ...ref, title: opt(), body: opt(), content_type: opt(), new_slug: opt(), published_at: opt(), ...fields }),
      handler: (a) => {
        ctx.write("update_content", a);
        if (a["content_type"] !== undefined && !CONTENT_TYPES.includes(String(a["content_type"]))) fail(`Invalid content_type '${String(a["content_type"])}'. Valid values: ${CONTENT_TYPES.join(", ")}`);
        const p = resolve(a["content_id"], a["slug"]);
        for (const [k, col] of Object.entries(colOf)) if (a[k] !== undefined) p[col] = a[k];
        if (a["new_slug"]) p["slug"] = a["new_slug"];
        if (a["published_at"]) p["publishedAt"] = a["published_at"];
        p["updatedAt"] = ctx.now().toISOString();
        const { distributions: _d, metricSnapshots: _m, ...piece } = p;
        return piece;
      },
    },
    add_distribution: {
      description: "Record a distribution channel for a content piece.",
      input: z.object({ ...ref, channel: z.string(), url: opt(), status: z.string().optional().default("planned"), notes: opt() }),
      handler: (a) => {
        ctx.write("add_distribution", a);
        if (!CHANNELS.includes(String(a["channel"]))) fail(`Invalid channel '${String(a["channel"])}'. Valid values: ${CHANNELS.join(", ")}`);
        if (!String(a["url"] ?? "").trim()) fail("A distribution needs the URL where the content went live.");
        const p = resolve(a["content_id"], a["slug"]);
        const d: Row = { id: ctx.id("dist"), contentPieceId: p["id"], channel: a["channel"], url: a["url"], publishedAt: null, status: a["status"] ?? "planned", notes: a["notes"] ?? null, createdAt: ctx.now().toISOString() };
        p["distributions"] = [...((p["distributions"] as Row[]) ?? []), d];
        return d;
      },
    },
    log_content_metrics: {
      description: "Log a metric snapshot for a content piece.",
      input: z.object({ ...ref, pageviews: num(), unique_visitors: num(), avg_time_on_page: num(), bounce_rate: num(), organic_clicks: num(), impressions: num(), avg_position: num(), ctr: num(), social_shares: num(), backlinks: num(), comments: num(), signups: num(), conversion_rate: num(), notes: opt() }),
      handler: (a) => {
        ctx.write("log_content_metrics", a);
        const p = resolve(a["content_id"], a["slug"]);
        const cols: Record<string, string> = { pageviews: "pageviews", unique_visitors: "uniqueVisitors", avg_time_on_page: "avgTimeOnPage", bounce_rate: "bounceRate", organic_clicks: "organicClicks", impressions: "impressions", avg_position: "avgPosition", ctr: "ctr", social_shares: "socialShares", backlinks: "backlinks", comments: "comments", signups: "signups", conversion_rate: "conversionRate" };
        const s: Row = { id: ctx.id("snap"), contentPieceId: p["id"], snapshotDate: ctx.now().toISOString(), source: "mcp_pull", notes: a["notes"] ?? null, recordedBy: "mcp", createdAt: ctx.now().toISOString() };
        for (const [k, col] of Object.entries(cols)) s[col] = a[k] ?? null;
        p["metricSnapshots"] = [...snapshotsOf(p), s];
        return s;
      },
    },
    get_content_metrics: {
      description: "Get metric history for a content piece with trend summary (growing, flat, or declining).",
      input: z.object({ ...ref, limit: z.number().optional().default(24) }),
      handler: (a) => {
        const p = resolve(a["content_id"], a["slug"]);
        const snaps = snapshotsOf(p).slice(0, Number(a["limit"] ?? 24));
        const pv = snaps.filter((s) => typeof s["pageviews"] === "number").map((s) => s["pageviews"] as number);
        let trend = "insufficient_data";
        if (pv.length >= 3) {
          const mid = Math.floor(pv.length / 2);
          const recent = pv.slice(0, mid).reduce((x, y) => x + y, 0) / mid;
          const older = pv.slice(mid).reduce((x, y) => x + y, 0) / (pv.length - mid);
          const change = older === 0 ? (recent > 0 ? 1 : 0) : (recent - older) / older;
          trend = change > 0.1 ? "growing" : change < -0.1 ? "declining" : "flat";
        }
        return { content_id: p["id"], title: p["title"], slug: p["slug"], trend, performance_signal: performanceSignal(snaps), snapshot_count: snaps.length, snapshots: snaps };
      },
    },
    get_content_calendar: {
      description: "Get content pieces for a date range. Defaults to the current month.",
      input: z.object({ from: opt(), to: opt() }),
      handler: (a) => {
        const now = ctx.now();
        const from = a["from"] ? new Date(String(a["from"])) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const to = a["to"] ? new Date(String(a["to"])) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) fail("Invalid date format. Use ISO 8601 (e.g. 2026-04-01).");
        const inRange = (d: unknown) => d && new Date(String(d)) >= from && new Date(String(d)) <= to;
        const scheduled = ctx.ws.content.filter((p) => p["publishedAt"] && inRange(p["publishedAt"]));
        const unscheduled = ctx.ws.content.filter((p) => !p["publishedAt"] && inRange(p["createdAt"]));
        const base = (p: Row) => ({ id: p["id"], title: p["title"], slug: p["slug"], content_type: p["contentType"], status: p["status"] });
        return {
          from: from.toISOString().slice(0, 10),
          to: to.toISOString().slice(0, 10),
          scheduled: scheduled.map((p) => ({ ...base(p), published_at: p["publishedAt"], campaign: campaignRef(ctx, p["campaignId"])?.["name"] ?? null })),
          unscheduled: unscheduled.map((p) => ({ ...base(p), created_at: p["createdAt"], campaign: campaignRef(ctx, p["campaignId"])?.["name"] ?? null })),
        };
      },
    },
    archive_content: {
      description: "Archive a content piece. Accepts content ID, slug, or title partial match. Sets status to 'archived'. The piece remains in the database.",
      input: z.object({ ...ref, title: opt() }),
      handler: (a) => {
        ctx.write("archive_content", a);
        const p = resolve(a["content_id"], a["slug"], a["title"]);
        p["status"] = "archived";
        return `Archived content piece '${String(p["title"])}' (slug: ${String(p["slug"] ?? "none")}).`;
      },
    },
    delete_content: {
      description: "Hard delete a content piece. Accepts content ID, slug, or title partial match. Distributions and metric snapshots cascade.",
      input: z.object({ ...ref, title: opt() }),
      handler: (a) => {
        ctx.write("delete_content", a);
        const p = resolve(a["content_id"], a["slug"], a["title"]);
        ctx.ws.content = ctx.ws.content.filter((x) => x !== p);
        return `Deleted content piece '${String(p["title"])}' (slug: ${String(p["slug"] ?? "none")}).`;
      },
    },
  };
}

function campaignTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const find = (id: string): Row => ctx.ws.campaigns.find((c) => c["id"] === id) ?? fail(`No campaign found with ID '${id}'. Active campaigns: ${ctx.ws.campaigns.filter((c) => c["status"] === "active").map((c) => c["name"]).join(", ") || "none"}`);
  const detail = (c: Row): Row => ({
    ...c,
    artifacts: ctx.ws.artifacts.filter((a) => a["campaignId"] === c["id"]).map((a) => ({ id: a["id"], title: a["title"], type: a["type"], status: a["status"], createdAt: a["createdAt"] })),
    sessions: ctx.ws.sessions.filter((s) => s["campaignId"] === c["id"]).map((s) => ({ id: s["id"], title: s["title"], mode: s["mode"], createdAt: s["createdAt"] })),
    performanceLogs: ctx.ws.performanceLogs.filter((p) => p["campaignId"] === c["id"] && p["logType"] !== "context_proposal"),
  });
  const fields = { name: opt(), description: opt(), goal: opt(), channels: z.array(z.string()).optional(), priority: z.enum(["high", "medium", "low"]).optional(), start_date: opt(), end_date: opt() };
  const apply = (c: Row, a: Row) => {
    for (const [k, col] of Object.entries({ name: "name", description: "description", goal: "goal", channels: "channels", priority: "priority", start_date: "startDate", end_date: "endDate", status: "status" })) if (a[k] !== undefined) c[col] = a[k];
    c["updatedAt"] = ctx.now().toISOString();
  };
  return {
    list_campaigns: {
      description: "List campaigns. Defaults to active campaigns only.",
      input: z.object({ status: z.enum(["planning", "active", "paused", "complete", "archived", "all"]).optional().default("active") }),
      handler: (a) =>
        ctx.ws.campaigns
          .filter((c) => (a["status"] ?? "active") === "all" || c["status"] === (a["status"] ?? "active"))
          .map((c) => ({ id: c["id"], name: c["name"], status: c["status"], priority: c["priority"], channels: c["channels"] ?? [], artifacts: ctx.ws.artifacts.filter((x) => x["campaignId"] === c["id"]).length, sessions: ctx.ws.sessions.filter((s) => s["campaignId"] === c["id"]).length, performanceLogs: ctx.ws.performanceLogs.filter((p) => p["campaignId"] === c["id"] && p["logType"] !== "context_proposal").length, createdAt: c["createdAt"], updatedAt: c["updatedAt"] })),
    },
    get_campaign: {
      description: "Get full details for a specific campaign including linked sessions, artifacts, and performance log entries.",
      input: z.object({ campaign_id: opt(), name: opt() }),
      handler: (a) => {
        if (!a["campaign_id"] && !a["name"]) fail("Provide either campaign_id or name.");
        if (a["campaign_id"]) return detail(find(String(a["campaign_id"])));
        const hits = ctx.ws.campaigns.filter((c) => contains(c["name"], String(a["name"])));
        if (hits.length === 0) fail(`No campaign found matching '${String(a["name"])}'. Active campaigns: ${ctx.ws.campaigns.filter((c) => c["status"] === "active").map((c) => c["name"]).join(", ") || "none"}`);
        if (hits.length > 1) return `Found ${hits.length} campaigns matching '${String(a["name"])}': ${hits.map((c) => `${String(c["name"])} (${String(c["id"])})`).join(", ")}. Which did you mean? Provide the campaign_id.`;
        return detail(hits[0]!);
      },
    },
    create_campaign: {
      description: "Create a new campaign.",
      input: z.object({ ...fields, name: z.string() }),
      handler: (a) => {
        ctx.write("create_campaign", a);
        const now = ctx.now().toISOString();
        const c: Row = { id: ctx.id("cmpgn"), status: "planning", priority: "medium", channels: [], description: null, goal: null, startDate: null, endDate: null, createdAt: now };
        apply(c, a);
        ctx.ws.campaigns.push(c);
        return c;
      },
    },
    update_campaign: {
      description: "Update any fields on a campaign — name, description, goal, channels, dates, priority.",
      input: z.object({ campaign_id: z.string(), ...fields }),
      handler: (a) => {
        ctx.write("update_campaign", a);
        const c = find(String(a["campaign_id"]));
        apply(c, a);
        return c;
      },
    },
    update_campaign_status: {
      description: "Change the status of a campaign.",
      input: z.object({ campaign_id: z.string(), status: z.enum(["planning", "active", "paused", "complete", "archived"]) }),
      handler: (a) => {
        ctx.write("update_campaign_status", a);
        const c = find(String(a["campaign_id"]));
        apply(c, { status: a["status"] });
        return c;
      },
    },
    delete_campaign: {
      description: "Permanently delete a campaign. Refuses if the campaign has attached artifacts, sessions, content, research, or performance logs — returns counts so you know what's blocking.",
      input: z.object({ campaign_id: z.string() }),
      handler: (a) => {
        ctx.write("delete_campaign", a);
        const c = ctx.ws.campaigns.find((x) => x["id"] === a["campaign_id"]) ?? fail(`Campaign '${String(a["campaign_id"])}' not found.`);
        const counts = { artifacts: ctx.ws.artifacts.filter((x) => x["campaignId"] === c["id"]).length, content: ctx.ws.content.filter((x) => x["campaignId"] === c["id"]).length, performanceLogs: ctx.ws.performanceLogs.filter((x) => x["campaignId"] === c["id"]).length };
        if (Object.values(counts).some((n) => n > 0)) fail(JSON.stringify({ error: "campaign_not_empty", message: `Campaign '${String(c["name"])}' still has linked records.`, counts }));
        ctx.ws.campaigns = ctx.ws.campaigns.filter((x) => x !== c);
        return `Deleted campaign '${String(c["name"])}' (${String(c["id"])}).`;
      },
    },
  };
}

function taskTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const summarize = (t: Row): Row => ({
    id: t["id"], title: t["title"], description: t["description"] ?? null, status: t["status"], priority: t["priority"], source: t["source"] ?? "mcp", dueDate: t["dueDate"] ?? null, assigneeId: t["assigneeId"] ?? null, completedAt: t["completedAt"] ?? null,
    links: {
      campaign: campaignRef(ctx, t["campaignId"])?.["name"] ?? null,
      artifact: ctx.ws.artifacts.find((a) => a["id"] === t["artifactId"])?.["title"] ?? null,
      contentPiece: ctx.ws.content.find((c) => c["id"] === t["contentPieceId"])?.["title"] ?? null,
      researchEntry: ctx.ws.research.find((r) => r["id"] === t["researchEntryId"])?.["title"] ?? null,
      session: ctx.ws.sessions.find((s) => s["id"] === t["sessionId"])?.["title"] ?? null,
    },
    createdAt: t["createdAt"], updatedAt: t["updatedAt"],
  });
  const find = (id?: string, title?: string): Row => {
    if (!id && !title) fail("Provide task_id or task_title.");
    const t = id ? ctx.ws.tasks.find((x) => x["id"] === id) : ctx.ws.tasks.find((x) => !["done", "canceled"].includes(String(x["status"])) && contains(x["title"], String(title)));
    return t ?? fail(`Task '${String(id ?? title)}' not found.`);
  };
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
  const links = { campaign_id: opt(), campaign_name: opt(), artifact_id: opt(), artifact_title: opt(), content_piece_id: opt(), research_entry_id: opt(), session_id: opt() };
  const dueIso = (d: unknown) => (typeof d === "string" ? `${d}T23:59:59.999Z` : d);
  return {
    list_tasks: {
      description: "List the team's tasks (the work queue). Defaults to open tasks (todo, in_progress and review — a task in review is finished work waiting for a person to close it). Filter by status, assignee, linked campaign/artifact/content/research/session, or due date.",
      input: z.object({ status: z.enum(TASK_STATUSES).optional(), assignee_id: opt(), include_closed: z.boolean().optional(), due_before: date.optional(), ...links }),
      handler: (a) => {
        const campaignId = resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]);
        return ctx.ws.tasks
          .filter((t) => (a["status"] ? t["status"] === a["status"] : a["include_closed"] || !["done", "canceled"].includes(String(t["status"]))))
          .filter((t) => (!a["assignee_id"] || t["assigneeId"] === a["assignee_id"]) && (!campaignId || t["campaignId"] === campaignId) && (!a["artifact_id"] || t["artifactId"] === a["artifact_id"]) && (!a["research_entry_id"] || t["researchEntryId"] === a["research_entry_id"]) && (!a["content_piece_id"] || t["contentPieceId"] === a["content_piece_id"]))
          .filter((t) => !a["due_before"] || (t["dueDate"] && iso(t["dueDate"]) <= String(dueIso(a["due_before"]))))
          .map(summarize);
      },
    },
    create_task: {
      description: "Create a task in the team's work queue. Tasks are how the team tracks follow-up work; create one whenever the user asks for next steps, follow-ups or action items to be tracked. Link it to the campaign, artifact, content piece or research entry it came from so it shows up in context.",
      input: z.object({ title: z.string().trim().min(1).max(300), description: z.string().max(5000).optional(), priority: z.enum(["high", "medium", "low"]).optional(), due_date: date.optional(), assignee_id: opt(), ...links }),
      handler: (a) => {
        ctx.write("create_task", a);
        const now = ctx.now().toISOString();
        const t: Row = { id: ctx.id("task"), title: a["title"], description: a["description"] ?? null, status: "todo", priority: a["priority"] ?? "medium", source: "mcp", dueDate: dueIso(a["due_date"]) ?? null, assigneeId: a["assignee_id"] ?? null, completedAt: null, createdBy: "mcp", campaignId: resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]) ?? null, artifactId: a["artifact_id"] ?? null, contentPieceId: a["content_piece_id"] ?? null, researchEntryId: a["research_entry_id"] ?? null, sessionId: a["session_id"] ?? null, createdAt: now, updatedAt: now };
        ctx.ws.tasks.push(t);
        return summarize(t);
      },
    },
    update_task: {
      description: "Update a task by id or title. Only the fields you pass change. Pass null for due_date or assignee_id to clear them. An agent cannot set 'done' or 'canceled'.",
      input: z.object({ task_id: opt(), task_title: opt(), title: opt(), description: z.string().nullable().optional(), status: z.enum(TASK_STATUSES).optional(), priority: z.enum(["high", "medium", "low"]).optional(), due_date: date.nullable().optional(), assignee_id: z.string().nullable().optional(), campaign_id: opt(), artifact_id: opt(), content_piece_id: opt(), research_entry_id: opt() }),
      handler: (a) => {
        ctx.write("update_task", a);
        const t = find(a["task_id"], a["task_title"]);
        if (a["status"] === "done" || a["status"] === "canceled") fail(`An agent cannot set a task to '${String(a["status"])}'. Move it to 'review' when the work is finished and a person will close it. Settable: todo, in_progress, review.`);
        for (const [k, col] of Object.entries({ title: "title", description: "description", status: "status", priority: "priority", assignee_id: "assigneeId", campaign_id: "campaignId", artifact_id: "artifactId", content_piece_id: "contentPieceId", research_entry_id: "researchEntryId" })) if (a[k] !== undefined) t[col] = a[k];
        if (a["due_date"] !== undefined) t["dueDate"] = a["due_date"] === null ? null : dueIso(a["due_date"]);
        t["updatedAt"] = ctx.now().toISOString();
        return summarize(t);
      },
    },
    submit_task_for_review: {
      description: "Hand a finished task back to a person. Moves it to 'review'; someone then closes it. Use this when the work is done — an agent cannot mark a task done itself.",
      input: z.object({ task_id: opt(), task_title: opt(), note: z.string().max(2000).optional() }),
      handler: (a) => {
        ctx.write("submit_task_for_review", a);
        const t = find(a["task_id"], a["task_title"]);
        if (t["status"] === "done") return { ...summarize(t), _alreadyDone: true };
        if (t["status"] === "review") return { ...summarize(t), _alreadyInReview: true };
        t["status"] = "review";
        if (a["note"]) t["description"] = `${t["description"] ? `${String(t["description"])}\n\n` : ""}${String(a["note"])}`;
        return summarize(t);
      },
    },
    delete_task: {
      description: "Permanently delete a task for cleanup, including completed or canceled tasks by ID. Use submit_task_for_review for finished work that should be reviewed instead of removed.",
      input: z.object({ task_id: opt(), task_title: opt() }),
      handler: (a) => {
        ctx.write("delete_task", a);
        const t = find(a["task_id"], a["task_title"]);
        ctx.ws.tasks = ctx.ws.tasks.filter((x) => x !== t);
        return { id: t["id"], deleted: true };
      },
    },
  };
}

function performanceTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const proposals = () => ctx.ws.performanceLogs.filter((p) => Array.isArray(p["proposedContextUpdates"]) && (p["proposedContextUpdates"] as unknown[]).length > 0);
  return {
    log_performance: {
      description: "Log performance results for an artifact or campaign. Accepts any metric names as key-value pairs. Triggers AI synthesis automatically and returns any proposed context updates in the response.",
      input: z.object({ artifact_id: opt(), artifact_title: opt(), campaign_id: opt(), campaign_name: opt(), metrics: z.record(z.string(), z.union([z.string(), z.number()])).optional(), qualitative_notes: opt(), what_worked: opt(), what_didnt: opt(), period_start: opt(), period_end: opt() }),
      handler: (a) => {
        ctx.write("log_performance", a);
        const artifact = a["artifact_id"] ? ctx.ws.artifacts.find((x) => x["id"] === a["artifact_id"]) : a["artifact_title"] ? ctx.ws.artifacts.find((x) => contains(x["title"], String(a["artifact_title"]))) : undefined;
        const campaignId = resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]) ?? (artifact?.["campaignId"] as string | undefined);
        if (!artifact && !campaignId) fail("At least one of artifact_id, artifact_title, campaign_id, or campaign_name is required.");
        if (!campaignId) fail("Could not determine campaign. Provide campaign_id or campaign_name.");
        const id = ctx.id("plog");
        ctx.ws.performanceLogs.push({ id, artifactId: artifact?.["id"] ?? null, campaignId, logType: artifact ? "artifact" : "campaign", metrics: a["metrics"] ?? null, qualitativeNotes: a["qualitative_notes"] ?? null, whatWorked: a["what_worked"] ?? null, whatDidnt: a["what_didnt"] ?? null, proposedContextUpdates: null, contextUpdateStatus: "none", recordedBy: "mcp", recordedAt: ctx.now().toISOString(), periodStart: a["period_start"] ?? null, periodEnd: a["period_end"] ?? null });
        return { log_id: id, synthesis_summary: "No context updates proposed", proposed_context_updates: [] };
      },
    },
    get_performance_log: {
      description: "Get performance log entries for a campaign or artifact.",
      input: z.object({ campaign_id: opt(), campaign_name: opt(), artifact_id: opt(), limit: z.number().optional().default(10) }),
      handler: (a) => {
        const campaignId = resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]);
        return ctx.ws.performanceLogs
          .filter((p) => p["logType"] !== "context_proposal" && (!campaignId || p["campaignId"] === campaignId) && (!a["artifact_id"] || p["artifactId"] === a["artifact_id"]))
          .sort((x, y) => iso(y["recordedAt"]).localeCompare(iso(x["recordedAt"])))
          .slice(0, Number(a["limit"] ?? 10));
      },
    },
    get_close_the_loop_queue: {
      description: "List artifacts that are live but have not had results logged yet. due_date is when results are due (go-live + 14 days). days_overdue is positive when past due, negative when still upcoming.",
      input: z.object({ overdue_only: z.boolean().optional().default(false) }),
      handler: (a) => {
        const now = ctx.now().getTime();
        return ctx.ws.artifacts
          .filter((x) => x["status"] === "live" && !ctx.ws.performanceLogs.some((p) => p["artifactId"] === x["id"]))
          .map((x) => {
            const due = new Date(new Date(iso(x["updatedAt"] ?? x["createdAt"])).getTime() + 14 * DAY);
            return { artifact_id: x["id"], title: x["title"], type: x["type"], campaign_name: campaignRef(ctx, x["campaignId"])?.["name"], due_date: due.toISOString(), days_overdue: Math.floor((now - due.getTime()) / DAY) };
          })
          .filter((r) => !a["overdue_only"] || r.days_overdue > 0);
      },
    },
    list_proposals: {
      description: "List pending context update proposals awaiting review.",
      input: z.object({ status: z.enum(["pending", "approved", "rejected", "all"]).optional().default("pending") }),
      handler: (a) => proposals().filter((p) => (a["status"] ?? "pending") === "all" || p["contextUpdateStatus"] === (a["status"] ?? "pending")),
    },
    action_proposal: {
      description: "Approve or reject a pending context update proposal. Each proposed field is decided independently: pass `field` to decide just that one, or omit it to decide every field still pending.",
      input: z.object({ log_id: z.string(), action: z.enum(["approved", "rejected"]), field: opt(), value: opt(), modified_updates: z.array(z.object({ field: z.string(), current: z.string().optional(), proposed: z.unknown(), rationale: z.string().optional() })).optional() }),
      handler: (a) => {
        ctx.write("action_proposal", a);
        const p = proposals().find((x) => x["id"] === a["log_id"]) ?? fail(`No proposal log '${String(a["log_id"])}'.`);
        const items = p["proposedContextUpdates"] as Row[];
        const decided = items.filter((i) => (!a["field"] || i["field"] === a["field"]) && (i["status"] ?? "pending") === "pending");
        for (const i of decided) i["status"] = a["action"];
        p["contextUpdateStatus"] = items.every((i) => i["status"] !== "pending") ? a["action"] : "pending";
        return { success: true, decided: decided.map((i) => ({ field: i["field"], decision: a["action"] })), proposal_status: p["contextUpdateStatus"], new_context_version_id: a["action"] === "approved" ? ctx.id("ctx") : null };
      },
    },
  };
}

function workspaceTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const startOfWeek = (now: Date) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d;
  };
  const section = <T>(name: string, items: T[], failed: string[]) => (failed.includes(name) ? { items: [] as T[], more: false } : { items: items.slice(0, 10), more: items.length > 10 });
  const task = (t: Row) => ({ id: t["id"], title: t["title"], status: t["status"], priority: t["priority"], dueDate: t["dueDate"] ?? null, assigneeId: t["assigneeId"] ?? null, campaignName: campaignRef(ctx, t["campaignId"])?.["name"] ?? null });
  const piece = (p: Row) => ({ id: p["id"], title: p["title"], slug: p["slug"], contentType: p["contentType"], status: p["status"], publishedAt: p["publishedAt"] ?? null });
  return {
    get_dashboard_summary: {
      description: "Get a summary of the current Quiver workspace — active campaigns, recent activity, close-the-loop queue count, current context version number, and pending proposal count. Call this first to orient.",
      handler: () => ({
        context_version: ctx.ws.context["version"] ?? 0,
        context_last_updated: ctx.ws.context["createdAt"] ?? null,
        active_campaigns: ctx.ws.campaigns.filter((c) => c["status"] === "active").length,
        pending_proposals: ctx.ws.performanceLogs.filter((p) => p["contextUpdateStatus"] === "pending").length,
        close_the_loop_queue: ctx.ws.artifacts.filter((x) => x["status"] === "live" && !ctx.ws.performanceLogs.some((p) => p["artifactId"] === x["id"])).length,
        recent_sessions: ctx.ws.sessions.slice(0, 5).map((s) => ({ title: s["title"], mode: s["mode"], updated_at: s["updatedAt"] })),
        recent_artifacts: [...ctx.ws.artifacts].sort((a, b) => iso(b["updatedAt"]).localeCompare(iso(a["updatedAt"]))).slice(0, 5).map((a) => ({ title: a["title"], type: a["type"], status: a["status"] })),
      }),
    },
    get_this_week: {
      description: "The workspace's focused list for a week: what needs a person (overdue tasks, tasks due, artifacts waiting on approval, content scheduled), what is landing (content publishing, competitor scans due) and what already shipped. `unavailable` names the lists that could not be read.",
      input: z.object({ from: opt(), to: opt() }),
      handler: (a) => {
        const now = ctx.now();
        const from = a["from"] ? new Date(String(a["from"])) : startOfWeek(now);
        const to = a["to"] ? new Date(String(a["to"])) : new Date(startOfWeek(now).getTime() + 7 * DAY - 1);
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) fail("from and to must be ISO timestamps.");
        if (to <= from) fail("to must be after from.");
        const failed = ctx.ws.settings.thisWeekUnavailable ?? [];
        const open = ctx.ws.tasks.filter((t) => ["todo", "in_progress"].includes(String(t["status"])));
        const due = (t: Row) => (t["dueDate"] ? new Date(iso(t["dueDate"])) : null);
        const week = {
          needs_you: {
            overdueTasks: section("overdueTasks", open.filter((t) => due(t) && due(t)! < now).map(task), failed),
            tasksDue: section("tasksDue", open.filter((t) => due(t) && due(t)! >= now && due(t)! <= to).map(task), failed),
            tasksInReview: section("tasksInReview", ctx.ws.tasks.filter((t) => t["status"] === "review").map(task), failed),
            artifactsInReview: section("artifactsInReview", ctx.ws.artifacts.filter((x) => x["status"] === "review").map((x) => ({ id: x["id"], title: x["title"], type: x["type"], campaignName: campaignRef(ctx, x["campaignId"])?.["name"] ?? null })), failed),
            contentScheduled: section("contentScheduled", ctx.ws.content.filter((p) => p["publishedAt"] && new Date(iso(p["publishedAt"])) < now && p["status"] !== "published").map(piece), failed),
            researchUnreviewed: section("researchUnreviewed", ctx.ws.research.filter((r) => !r["reviewedAt"]).map((r) => ({ id: r["id"], title: r["title"], sourceType: r["sourceType"], createdAt: r["createdAt"] })), failed),
          },
          landing: {
            contentPublishing: section("contentPublishing", ctx.ws.content.filter((p) => p["publishedAt"] && new Date(iso(p["publishedAt"])) >= now && new Date(iso(p["publishedAt"])) <= to).map(piece), failed),
            scansDue: section("scansDue", [] as Row[], failed),
          },
          shipped: {
            activity: section("activity", ctx.ws.content.filter((p) => p["status"] === "published" && p["publishedAt"] && new Date(iso(p["publishedAt"])) >= from && new Date(iso(p["publishedAt"])) <= now).map((p) => ({ id: `act_${String(p["id"])}`, action: "content.published", summary: `Published ${String(p["title"])}`, title: p["title"], href: `/content/${String(p["id"])}`, entityType: "content", entityId: p["id"], createdAt: p["publishedAt"] })), failed),
            tasksCompleted: section("tasksCompleted", ctx.ws.tasks.filter((t) => t["status"] === "done" && t["completedAt"] && new Date(iso(t["completedAt"])) >= from).map(task), failed),
          },
        };
        const counts = [...Object.values(week.needs_you), ...Object.values(week.landing), ...Object.values(week.shipped)].reduce((n, s) => n + s.items.length, 0);
        return { period: { from: from.toISOString(), to: to.toISOString() }, quiet: failed.length === 0 && counts === 0, unavailable: failed, ...week };
      },
    },
  };
}

function memoryTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const person = () => personOf(ctx.ws.settings);
  const owner = (scope: string): string | null => {
    if (scope === "workspace") return null;
    const p = person();
    if (!p) fail('Scope "me" needs a person: use a personal key or a signed-in connector. The agent key reads and writes workspace memories only.');
    return p;
  };
  const scope = z.enum(["me", "workspace"]);
  const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 2) ?? [];
  return {
    remember: {
      description: 'Save a fact about how to work with the person in this session (scope "me") or with the whole workspace (scope "workspace"): a preference, a correction, a habit. Never positioning, audience or product claims — propose those with propose_context_update. A near-duplicate of an existing memory returns that memory instead.',
      input: z.object({ fact: z.string().trim().min(3).max(1000), scope, source: z.string().trim().max(200).optional(), tags: z.array(z.string().trim().min(1).max(50)).max(20).optional() }),
      handler: (a) => {
        ctx.write("remember", a);
        const userId = owner(String(a["scope"]));
        const norm = (s: unknown) => String(s).trim().replace(/\s+/g, " ").toLowerCase();
        const dup = ctx.ws.memories.find((m) => m["userId"] === userId && m["status"] !== "retired" && norm(m["fact"]) === norm(a["fact"]));
        if (dup) return { id: dup["id"], created: false, scope: a["scope"] };
        const id = ctx.id("mem");
        ctx.ws.memories.unshift({ id, userId, fact: a["fact"], source: a["source"] ?? null, tags: a["tags"] ?? [], status: "active", contradictsId: null, mergedIntoId: null, createdBy: person() ?? "agent", createdAt: ctx.now().toISOString(), lastRecalledAt: null, recallCount: 0, recalls: [] });
        return { id, created: true, scope: a["scope"] };
      },
    },
    recall: {
      description: 'Recall the memories most relevant to a query, best first: scope "me" for the person in this session, "workspace" for shared ones. Call both at the start of a task. host says where you are running (chat, cowork, claude-code, agent, other) for the recall log.',
      input: z.object({ query: z.string().trim().min(1).max(4000), scope, limit: z.number().int().min(1).max(20).optional(), host: z.enum(["chat", "cowork", "claude-code", "agent", "other"]).optional() }),
      handler: (a) => {
        const userId = owner(String(a["scope"]));
        const q = new Set(words(String(a["query"])));
        return ctx.ws.memories
          .filter((m) => m["userId"] === userId && m["status"] === "active")
          .map((m) => ({ m, score: words(`${String(m["fact"])} ${((m["tags"] as string[]) ?? []).join(" ")}`).filter((w) => q.has(w)).length }))
          .filter((x) => x.score > 0)
          .sort((x, y) => y.score - x.score)
          .slice(0, Number(a["limit"] ?? 5))
          .map(({ m, score }) => ({ id: m["id"], fact: m["fact"], source: m["source"] ?? null, tags: m["tags"] ?? [], score: Math.round((score / Math.max(q.size, 1)) * 10_000) / 10_000, similarity: null, matched_by: ["text"], created_at: m["createdAt"] }));
      },
    },
    forget: {
      description: 'Delete a memory: one of your own (scope "me", the default when you are a person) or a workspace memory (scope "workspace").',
      input: z.object({ id: z.string().min(1), scope: scope.optional() }),
      handler: (a) => {
        ctx.write("forget", a);
        const s = String(a["scope"] ?? (person() ? "me" : "workspace"));
        if (s === "workspace" && !person()) fail("The agent key cannot forget a workspace memory. A workspace member does this with their own key or on the Memory page.");
        const userId = owner(s);
        const before = ctx.ws.memories.length;
        ctx.ws.memories = ctx.ws.memories.filter((m) => !(m["id"] === a["id"] && m["userId"] === userId));
        if (ctx.ws.memories.length === before) fail(`No ${s} memory '${String(a["id"])}' to forget.`);
        return { id: a["id"], deleted: true };
      },
    },
    list_memories: {
      description: "List memories in a scope, active first, each with its recent recalls. filter: status (active, retired, contradicted), tag, or text contained in the fact.",
      input: z.object({ scope, filter: z.object({ status: z.enum(["active", "retired", "contradicted"]).optional(), tag: z.string().max(50).optional(), text: z.string().max(200).optional() }).optional() }),
      handler: (a) => {
        const userId = owner(String(a["scope"]));
        const f = (a["filter"] ?? {}) as Row;
        const rank: Record<string, number> = { active: 0, contradicted: 1, retired: 2 };
        return ctx.ws.memories
          .filter((m) => m["userId"] === userId && (!f["status"] || m["status"] === f["status"]) && (!f["tag"] || ((m["tags"] as string[]) ?? []).includes(String(f["tag"]))) && (!f["text"] || contains(m["fact"], String(f["text"]))))
          .sort((x, y) => (rank[String(x["status"])] ?? 3) - (rank[String(y["status"])] ?? 3) || iso(y["createdAt"]).localeCompare(iso(x["createdAt"])))
          .map((m) => ({ recalls: [], ...m }));
      },
    },
    groom: {
      description: "Groom the workspace's memories now (it also runs nightly): merge near-duplicates, retire facts not recalled within the stale window, flag contradictions, and propose context changes for memories that read as marketing truth.",
      handler: () => ({ merged: 0, retired: 0, contradictions: 0, proposed: 0, skipped: [] }),
    },
  };
}

const POSITION_POINTS: Record<string, number> = { first: 20, in_list: 13, last: 7, absent: 0 };
const FRAMING_POINTS: Record<string, number> = { recommended: 10, neutral: 6, hedged: 3, negative: 0 };

/** Quiver Hosted's computeRollups (lib/visibility/rules.ts). */
export function computeRollups(answers: Row[], brand: string) {
  const answered = answers.filter((a) => a["outcome"] === "answered");
  const scores = answered
    .filter((a) => a["mentioned"] !== undefined)
    .map((a) => (a["mentioned"] ? 40 : 0) + (a["cited"] ? 30 : 0) + (POSITION_POINTS[String(a["position"] ?? (a["mentioned"] ? "in_list" : "absent"))] ?? 0) + (a["framing"] ? (FRAMING_POINTS[String(a["framing"])] ?? 0) : 0));
  const tally = (key: (a: Row) => string) => {
    const out: Record<string, { named: number; of: number }> = {};
    for (const a of answered) {
      const k = key(a);
      out[k] = out[k] ?? { named: 0, of: 0 };
      out[k].of += 1;
      if (a["mentioned"]) out[k].named += 1;
    }
    return out;
  };
  const competitors = (a: Row) => ((a["competitors_named"] as Row[]) ?? []).map((c) => String(c["name"]));
  const brands = new Map<string, number>();
  for (const a of answered) {
    const names = new Set<string>([...competitors(a), ...((a["other_brands"] as string[]) ?? [])]);
    if (a["mentioned"]) names.add(brand);
    for (const n of names) brands.set(n, (brands.get(n) ?? 0) + 1);
  }
  const share = Object.fromEntries([...brands].map(([n, k]) => [n, Math.round((k / answered.length) * 1000) / 1000]));
  const gapMap = new Map<string, { engines: Set<string>; competitors: Set<string> }>();
  for (const a of answered) {
    if (a["group"] !== "problem_aware" || a["mentioned"] || competitors(a).length === 0) continue;
    const g = gapMap.get(String(a["prompt"])) ?? { engines: new Set<string>(), competitors: new Set<string>() };
    g.engines.add(String(a["engine"]));
    for (const n of competitors(a)) g.competitors.add(n);
    gapMap.set(String(a["prompt"]), g);
  }
  return {
    engines: [...new Set(answers.map((a) => String(a["engine"])))].sort(),
    prompts_run: answers.length,
    prompts_answered: answered.length,
    score: scores.length ? Math.round((scores.reduce((x, y) => x + y, 0) / scores.length) * 10) / 10 : null,
    named_in: { total: { named: answered.filter((a) => a["mentioned"]).length, of: answered.length }, by_engine: tally((a) => String(a["engine"])), by_group: tally((a) => String(a["group"])) },
    share_of_voice: share,
    gaps: [...gapMap].map(([prompt, g]) => ({ prompt, engines_absent: g.engines.size, competitors_named: [...g.competitors] })).sort((x, y) => y.engines_absent - x.engines_absent || x.prompt.localeCompare(y.prompt)),
  };
}

function metricAndVisibilityTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const slug = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}$/, 'A metric is a lowercase slug, e.g. "sessions_28d"');
  const findSet = (name: string) => visibilitySets(ctx.ws.context).find((s) => String(s["name"]).trim().toLowerCase() === name.trim().toLowerCase());
  const trend = (runs: Row[]) => {
    const sorted = runs.filter((r) => typeof r["score"] === "number").sort((a, b) => iso(b["started_at"]).localeCompare(iso(a["started_at"])));
    const latest = sorted[0];
    if (!latest) return null;
    const target = new Date(iso(latest["started_at"])).getTime() - 28 * DAY;
    const four = sorted.slice(1).filter((r) => new Date(iso(r["started_at"])).getTime() <= target + 3 * DAY).sort((a, b) => Math.abs(new Date(iso(a["started_at"])).getTime() - target) - Math.abs(new Date(iso(b["started_at"])).getTime() - target))[0];
    const round = (n: number) => Math.round(n * 10) / 10;
    return { score: latest["score"], vsPrevious: sorted[1] ? round(Number(latest["score"]) - Number(sorted[1]["score"])) : null, vsFourWeeks: four ? round(Number(latest["score"]) - Number(four["score"])) : null };
  };
  const answer = z.object({
    prompt: z.string().trim().min(1).max(2000), group: z.enum(["problem_aware", "comparison", "branded"]), engine: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,49}$/, 'An engine is a slug, e.g. "chatgpt", "google_ai_overview"'),
    outcome: z.enum(["answered", "no_answer", "no_overview"]).default("answered"), answer_text: z.string().max(100_000).optional(), citations: z.array(z.string().max(2000)).max(200).default([]),
    mentioned: z.boolean().optional(), cited: z.boolean().optional(), position: z.enum(["first", "in_list", "last", "absent"]).optional(), framing: z.enum(["recommended", "neutral", "hedged", "negative"]).optional(),
    framing_evidence: z.string().max(2000).optional(), competitors_named: z.array(z.object({ name: z.string().trim().min(1).max(200), position: z.number().int().min(1).max(100).optional() })).max(100).default([]),
    other_brands: z.array(z.string().trim().min(1).max(200)).max(100).default([]), scored_at: z.string().optional(),
  });
  const named = z.object({ named: z.number().int().min(0), of: z.number().int().min(0) });
  const rollups = z.object({
    started_at: opt(), finished_at: opt(), engines: z.array(z.string()).max(30).optional(), skipped: z.array(z.object({ engine: z.string().max(50), why: z.string().max(300) })).max(30).optional(),
    score: z.number().min(0).max(100).optional(), named_in: z.object({ total: named, by_engine: z.record(z.string(), named).optional(), by_group: z.record(z.string(), named).optional() }).optional(),
    share_of_voice: z.record(z.string(), z.number().min(0).max(1)).optional(), gaps: z.array(z.object({ prompt: z.string().max(2000), engines_absent: z.number().int().min(0), competitors_named: z.array(z.string().max(200)).max(50) })).max(500).optional(), cost_usd: z.number().min(0).optional(),
  });
  return {
    record_metrics: {
      description: "Record metric values, one row per metric: source (analytics, search_console, social, crm, email, visibility, custom), metric slug (e.g. sessions_28d), value, unit?, period? (day, 7d, 28d, point), captured_at? (ISO; default now), run_id?. One row per metric per UTC day: recording again that day replaces the value.",
      input: z.object({ rows: z.array(z.object({ source: z.enum(METRIC_SOURCES), metric: slug, value: z.number(), unit: z.string().max(20).optional(), period: z.enum(["day", "7d", "28d", "point"]).optional(), captured_at: z.string().optional(), run_id: z.string().max(100).optional() })).min(1).max(500) }),
      handler: (a) => {
        ctx.write("record_metrics", a);
        const rows = a["rows"] as Row[];
        for (const r of rows) {
          const at = String(r["captured_at"] ?? ctx.now().toISOString());
          const metrics = ctx.ws.metrics;
          const i = metrics.findIndex((m) => m["source"] === r["source"] && m["metric"] === r["metric"] && String(m["captured_at"]).slice(0, 10) === at.slice(0, 10));
          const row = { unit: null, period: null, run_id: null, ...r, captured_at: at };
          if (i >= 0) metrics[i] = row;
          else metrics.push(row);
        }
        return { recorded: rows.length };
      },
    },
    get_metrics: {
      description: "Read recorded metric values, oldest first, filtered by source, metric and since (ISO date-time). At most 5,000 rows; when more match, the newest are returned.",
      input: z.object({ source: z.enum(METRIC_SOURCES).optional(), metric: slug.optional(), since: z.string().optional() }),
      handler: (a) =>
        ctx.ws.metrics
          .filter((m) => (!a["source"] || m["source"] === a["source"]) && (!a["metric"] || m["metric"] === a["metric"]) && (!a["since"] || String(m["captured_at"]) >= String(a["since"])))
          .sort((x, y) => String(x["captured_at"]).localeCompare(String(y["captured_at"])))
          .slice(-5000)
          .map((m) => ({ source: m["source"] ?? null, metric: m["metric"], value: m["value"], unit: m["unit"] ?? null, period: m["period"] ?? null, captured_at: m["captured_at"], run_id: m["run_id"] ?? null })),
    },
    record_visibility_run: {
      description: "Record one run of an AI visibility prompt set: every answer (prompt, group, engine, outcome answered | no_answer | no_overview, answer_text, citations, mentioned, cited, position, framing with framing_evidence, competitors_named, other_brands) and the rollups (started_at, finished_at, engines, skipped, score, named_in, share_of_voice, gaps, cost_usd). Rollups you leave out are computed from the answers. The set must exist in context aiVisibility.sets.",
      input: z.object({ set: z.string().trim().min(1).max(200), answers: z.array(answer).min(1).max(2000), rollups: rollups.default({}) }),
      handler: (a) => {
        ctx.write("record_visibility_run", a);
        const set = findSet(String(a["set"]));
        if (!set) fail(`No prompt set '${String(a["set"])}' in context. Known: ${visibilitySets(ctx.ws.context).map((s) => s["name"]).join(", ") || "none — propose one with propose_context_update (aiVisibility)"}.`);
        const answers = a["answers"] as Row[];
        const r = (a["rollups"] ?? {}) as Row;
        const c = computeRollups(answers, String(((set["brand_terms"] as string) ?? "").split(",")[0]?.trim() || set["name"]));
        const run: Row = { id: ctx.id("vrun"), set: set["name"], started_at: r["started_at"] ?? ctx.now().toISOString(), finished_at: r["finished_at"] ?? ctx.now().toISOString(), engines: r["engines"] ?? c.engines, skipped: r["skipped"] ?? null, prompts_run: c.prompts_run, prompts_answered: c.prompts_answered, score: r["score"] ?? c.score, named_in: r["named_in"] ?? c.named_in, share_of_voice: r["share_of_voice"] ?? c.share_of_voice, gaps: r["gaps"] ?? c.gaps, cost_usd: r["cost_usd"] ?? 0 };
        ctx.ws.visibilityRuns.push(run);
        if (typeof run["score"] === "number") ctx.ws.metrics.push({ source: "visibility", metric: `visibility_score_${String(set["name"]).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "set"}`, value: run["score"], unit: "score", period: "point", captured_at: run["started_at"], run_id: run["id"] });
        return { run_id: run["id"], set: run["set"], score: run["score"], prompts_run: run["prompts_run"], prompts_answered: run["prompts_answered"], named_in: run["named_in"], gaps: (run["gaps"] as unknown[]).length };
      },
    },
    get_visibility_history: {
      description: "The last runs of a prompt set, newest first, with their rollups (score, named in, share of voice, gaps, engines, cost) and the score trend against the previous run and the run four weeks back.",
      input: z.object({ set: z.string().trim().min(1).max(200), runs: z.number().int().min(1).max(100).optional() }),
      handler: (a) => {
        const runs = ctx.ws.visibilityRuns.filter((r) => String(r["set"]).toLowerCase() === String(a["set"]).toLowerCase()).sort((x, y) => iso(y["started_at"]).localeCompare(iso(x["started_at"]))).slice(0, Number(a["runs"] ?? 12));
        return { set: a["set"], trend: trend(runs), runs: runs.map(({ set: _s, ...r }) => r) };
      },
    },
    record_aeo_audit: {
      description: "Record an AEO audit of a site: each check with its number, name, pass (true/false) and the evidence that decided it (the URL fetched, the status, the line matched). Returns the pass and fail counts and what changed since the last audit of that site.",
      input: z.object({ site: z.string().trim().min(1).max(2000), checks: z.array(z.object({ number: z.number().int().min(1).max(100), name: z.string(), pass: z.boolean(), evidence: z.string().max(5000).default("") })).min(1).max(100) }),
      handler: (a) => {
        ctx.write("record_aeo_audit", a);
        let site: string;
        try {
          site = new URL(String(a["site"])).origin;
        } catch {
          fail("site must be a public http(s) URL.");
        }
        const checks = a["checks"] as Row[];
        const prev = ctx.ws.aeoAudits.filter((x) => x["site"] === site).sort((x, y) => iso(y["run_at"]).localeCompare(iso(x["run_at"])))[0];
        const audit: Row = { id: ctx.id("aeo"), site, run_at: ctx.now().toISOString(), checks, passes: checks.filter((c) => c["pass"]).length, fails: checks.filter((c) => !c["pass"]).length };
        ctx.ws.aeoAudits.push(audit);
        const changed = prev ? checks.filter((c) => (prev["checks"] as Row[]).some((p) => p["number"] === c["number"] && p["pass"] !== c["pass"])).map((c) => ({ number: c["number"], name: c["name"], now: c["pass"] ? "pass" : "fail" })) : [];
        return { audit_id: audit["id"], site, passes: audit["passes"], fails: audit["fails"], changed_since_last: changed };
      },
    },
    get_aeo_history: {
      description: "The AEO audits of a site, newest first: passes N of M, every check (fails first) with its evidence, and what changed against the audit before it.",
      input: z.object({ site: z.string().trim().min(1).max(2000), limit: z.number().int().min(1).max(100).optional() }),
      handler: (a) => {
        let site: string;
        try {
          site = new URL(String(a["site"])).origin;
        } catch {
          fail("site must be a public http(s) URL.");
        }
        return ctx.ws.aeoAudits
          .filter((x) => x["site"] === site)
          .sort((x, y) => iso(y["run_at"]).localeCompare(iso(x["run_at"])))
          .slice(0, Number(a["limit"] ?? 12))
          .map((x) => ({ id: x["id"], run_at: x["run_at"], passes: x["passes"], fails: x["fails"], checks: [...(x["checks"] as Row[])].sort((p, q) => Number(p["pass"]) - Number(q["pass"]) || Number(p["number"]) - Number(q["number"])), changed_since_previous: [] }));
      },
    },
  };
}

export function workTools(ctx: StoreCtx): Record<string, ToolSpec> {
  return { ...contentTools(ctx), ...campaignTools(ctx), ...taskTools(ctx), ...performanceTools(ctx), ...workspaceTools(ctx), ...memoryTools(ctx), ...metricAndVisibilityTools(ctx) };
}
