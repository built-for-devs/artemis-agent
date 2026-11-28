// Fake Quiver tools for the workspace's library: context, research, artifacts and rubrics,
// competitors, sessions and the integrations config. Arguments and results follow Quiver
// Hosted's mcp/tools/{context,research,artifacts,rubrics,competitors,sessions,integrations}.ts.
import { z } from "zod";
import { contains, fail, iso, type Row, type StoreCtx, type ToolSpec } from "./fake-quiver-types.ts";

const CONTEXT_FIELDS = [
  "positioningStatement", "productCategory", "businessModel", "icpDefinition", "coreProblem", "messagingPillars",
  "keyDifferentiators", "competitiveLandscape", "whyAlternativesFallShort", "customerLanguage", "proofPoints",
  "activeHypotheses", "brandVoice", "wordsToUse", "wordsToAvoid", "audiences", "objections", "switchingDynamics",
  "learnings", "aiVisibility",
];
const ARTIFACT_TYPES = [
  "copywriting", "email_sequence", "cold_email", "social_content", "launch_strategy", "content_strategy", "positioning",
  "messaging", "ad_creative", "competitor_analysis", "seo", "cro", "ab_test", "landing_page", "one_pager", "pitch_deck",
  "rubric", "other",
] as const;
const ARTIFACT_STATUSES = ["draft", "review", "approved", "live", "archived"] as const;
const SOURCE_TYPES = ["call", "interview", "survey", "review", "forum", "support_ticket", "social", "common_room", "other"];
const CONTACT_STAGES = ["prospect", "customer", "churned", "never_converted"];
const THEMES = ["pricing", "onboarding", "competitor_mention", "feature_gap", "messaging", "icp_fit", "other"];
const SURFACES = ["homepage", "pricing", "features", "docs", "changelog", "blog", "careers", "other"] as const;
const opt = () => z.string().optional();

export function audienceList(context: Row): Row[] {
  const raw = context["audiences"];
  if (Array.isArray(raw)) return raw as Row[];
  if (raw && typeof raw === "object") return Object.entries(raw as Record<string, Row>).map(([slug, a]) => ({ slug, ...a }));
  return [];
}

export function visibilitySets(context: Row): Row[] {
  const raw = context["aiVisibility"] as Row | Row[] | null | undefined;
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.["sets"]) ? (raw["sets"] as Row[]) : [];
}

export function campaignRef(ctx: StoreCtx, id: unknown): Row | null {
  const c = ctx.ws.campaigns.find((x) => x["id"] === id);
  return c ? { id: c["id"], name: c["name"] } : null;
}

/** Quiver's resolveCampaignId: an exact id, else a case-insensitive partial name match, else the default campaign. */
export function resolveCampaignId(ctx: StoreCtx, id?: string, name?: string, fallbackToDefault = false): string | undefined {
  if (id) {
    if (!ctx.ws.campaigns.some((c) => c["id"] === id)) fail(`No campaign found with ID '${id}'.`);
    return id;
  }
  if (name) {
    const hits = ctx.ws.campaigns.filter((c) => contains(c["name"], name));
    if (hits.length === 0) fail(`No campaign found matching '${name}'.`);
    return String(hits[0]!["id"]);
  }
  if (!fallbackToDefault) return undefined;
  const unassigned = ctx.ws.campaigns.find((c) => c["name"] === "Unassigned");
  return unassigned ? String(unassigned["id"]) : undefined;
}

/** Workspace rubrics stored as artifacts of type rubric, like Quiver Hosted stores them. */
export function rubricArtifacts(ctx: StoreCtx): Row[] {
  return ctx.ws.rubrics.map((r) => {
    const audience = r["audience"] ? `, ${String(r["audience"])}` : "";
    return {
      id: String(r["artifact_id"] ?? `art_rubric_${String(r["output_type"])}${r["audience"] ? `_${String(r["audience"])}` : ""}`),
      title: String(r["title"] ?? `Rubric: ${String(r["output_type"])}${audience}`),
      type: "rubric",
      status: "approved",
      content: JSON.stringify(r, null, 2),
      skillUsed: "artemis:rubric",
      campaignId: null,
      createdBy: "onboarding",
      createdAt: String(r["created_at"] ?? "2026-09-01T09:00:00.000Z"),
      updatedAt: String(r["created_at"] ?? "2026-09-01T09:00:00.000Z"),
    };
  });
}

function allArtifacts(ctx: StoreCtx): Row[] {
  return [...ctx.ws.artifacts, ...rubricArtifacts(ctx)].sort((a, b) => iso(b["createdAt"]).localeCompare(iso(a["createdAt"])));
}

function artifactDetail(ctx: StoreCtx, a: Row): Row {
  return {
    ...a,
    campaign: campaignRef(ctx, a["campaignId"]),
    performanceLogs: ctx.ws.performanceLogs.filter((p) => p["artifactId"] === a["id"]).slice(0, 5),
  };
}

function rubricTool(ctx: StoreCtx): ToolSpec {
  return {
    description:
      'Get the scoring rubric for an output type: dimensions with what a 0, 2, 4 and 5 look like, sure_yes and sure_no lines, high and low thresholds, and the shape_prompt for the summary paragraph. The audience-specific rubric comes first, then one for every audience, then any other for that output type. When none exists, ask for one (save_artifact with type "rubric") rather than scoring without it.',
    input: z.object({ output_type: z.string().trim().min(1).max(64), audience: z.string().trim().max(64).optional() }),
    handler: (a) => {
      const type = String(a["output_type"]).toLowerCase();
      const wanted = a["audience"] ? String(a["audience"]).toLowerCase() : null;
      const arts = rubricArtifacts(ctx);
      const candidates = ctx.ws.rubrics.map((r, i) => ({ r, art: arts[i]! })).filter((x) => String(x.r["output_type"]).toLowerCase() === type);
      const aud = (r: Row) => (r["audience"] && r["audience"] !== "any" ? String(r["audience"]).toLowerCase() : null);
      const pick =
        (wanted ? candidates.find((x) => aud(x.r) === wanted) && { ...candidates.find((x) => aud(x.r) === wanted)!, match: "audience" } : undefined) ??
        (candidates.find((x) => aud(x.r) === null) ? { ...candidates.find((x) => aud(x.r) === null)!, match: "general" } : undefined) ??
        (candidates[0] ? { ...candidates[0], match: "other_audience" } : undefined);
      if (!pick) fail(`No rubric for output type '${String(a["output_type"])}'. Create one with save_artifact (type "rubric") or in the Quiver app before scoring.`);
      const { source_file: _s, artifact_id: _a, title: _t, created_at: _c, ...body } = pick.r;
      return { artifact_id: pick.art["id"], title: pick.art["title"], match: pick.match, ...body };
    },
  };
}

function contextTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const active = (): Row => {
    if (Object.keys(ctx.ws.context).length === 0) fail("No active context version found. Complete onboarding at /setup first.");
    return ctx.ws.context;
  };
  return {
    get_context: {
      description:
        "Get the current active product marketing context — positioning, product category, business model, ICP, core problem, messaging pillars, key differentiators, competitive landscape, why alternatives fall short, brand voice, customer language, proof points, audiences, objections, switching dynamics, learnings and the AI visibility prompt sets. Use get_audience to read one audience by slug.",
      handler: () => active(),
    },
    get_audience: {
      description: "Read one audience from the context by its slug: who they are, what they are measured on, what they fear, the words they use. Without a slug, lists every audience slug and name. Drafting skills take an audience and read exactly one.",
      input: z.object({ slug: z.string().trim().max(64).optional() }),
      handler: (a) => {
        const list = audienceList(active());
        if (!a["slug"]) return list.map((x) => ({ slug: x["slug"], name: x["name"] }));
        const hit = list.find((x) => String(x["slug"]).toLowerCase() === String(a["slug"]).toLowerCase());
        if (!hit) fail(`No audience '${String(a["slug"])}'. Known: ${list.length ? list.map((x) => x["slug"]).join(", ") : "none yet — propose one with propose_context_update"}.`);
        return { slug: hit["slug"], name: hit["name"] ?? "", whoTheyAre: hit["whoTheyAre"] ?? "", measuredOn: hit["measuredOn"] ?? "", fears: hit["fears"] ?? "", words: hit["words"] ?? "" };
      },
    },
    get_context_history: {
      description: "List all previous versions of the product marketing context with version number, change summary, who changed it, and when.",
      input: z.object({ limit: z.number().optional().default(10) }),
      handler: (a) =>
        [...ctx.ws.contextHistory]
          .sort((x, y) => Number(y["version"]) - Number(x["version"]))
          .slice(0, Number(a["limit"] ?? 10))
          .map((v) => ({ id: v["id"], version: v["version"], changeSummary: v["changeSummary"] ?? null, updateSource: v["updateSource"] ?? null, updatedBy: v["updatedBy"] ?? null, createdAt: v["createdAt"] })),
    },
    propose_context_update: {
      description: `Propose changes to the product marketing context for a person to review in the Quiver UI before they take effect. Call get_context first. "add" appends only new items to a list field; "correct" fixes one list item (replaces + item) or one non-list field (value) and needs what_is_wrong. One proposal per field. Valid fields: ${CONTEXT_FIELDS.join(", ")}.`,
      input: z.object({
        proposals: z
          .array(
            z.object({
              field: z.string(),
              op: z.enum(["add", "correct"]).optional(),
              items: z.array(z.unknown()).optional(),
              replaces: z.string().optional(),
              item: z.unknown().optional(),
              value: z.unknown().optional(),
              what_is_wrong: z.string().optional(),
              rationale: z.string(),
              current: z.unknown().optional(),
              proposed: z.unknown().optional(),
            }),
          )
          .min(1)
          .max(10),
        source_note: z.string().optional(),
      }),
      handler: (a) => {
        ctx.write("propose_context_update", a);
        const proposals = a["proposals"] as Row[];
        const bad = proposals.map((p) => String(p["field"])).filter((f) => !CONTEXT_FIELDS.includes(f));
        if (bad.length) fail(`Invalid context field(s): ${bad.join(", ")}. Valid fields: ${CONTEXT_FIELDS.join(", ")}`);
        const refused = proposals.filter((p) => p["op"] === "correct" && !p["what_is_wrong"]);
        const ok = proposals.filter((p) => !refused.includes(p));
        if (ok.length === 0) fail(`No proposal was created.\n${refused.map((p) => `${String(p["field"])}: a correction needs what_is_wrong.`).join("\n")}`);
        const id = ctx.id("plog");
        ctx.ws.performanceLogs.push({
          id,
          artifactId: null,
          campaignId: resolveCampaignId(ctx, undefined, undefined, true) ?? null,
          logType: "context_proposal",
          proposedContextUpdates: ok.map((p) => ({ ...p, status: "pending" })),
          contextUpdateStatus: "pending",
          qualitativeNotes: a["source_note"] ?? "Proposed via MCP",
          recordedBy: "mcp",
          recordedAt: ctx.now().toISOString(),
        });
        const fields = ok.map((p) => `${String(p["field"])} (${String(p["op"] ?? "correct")})`).join(", ");
        const note = refused.length ? `\nNot proposed:\n${refused.map((p) => `${String(p["field"])}: a correction needs what_is_wrong.`).join("\n")}` : "";
        return `Proposal created (log ID: ${id}).\nFields proposed: ${fields}${note}\nA person reviews and approves it at /context in the Quiver UI.`;
      },
    },
    apply_context_update: {
      description: "Immediately apply one or more field updates to the product marketing context, creating a new context version. This takes effect right away with no approval step — use only when the user has explicitly told you what to change. For AI-inferred suggestions, use propose_context_update instead.",
      input: z.object({ updates: z.record(z.string(), z.unknown()), change_summary: z.string() }),
      handler: (a) => {
        ctx.write("apply_context_update", a);
        const version = Number(ctx.ws.context["version"] ?? 1) + 1;
        ctx.ws.contextHistory.push({ id: ctx.ws.context["id"], version: ctx.ws.context["version"], changeSummary: ctx.ws.context["changeSummary"], createdAt: ctx.ws.context["createdAt"] });
        ctx.ws.context = { ...ctx.ws.context, ...(a["updates"] as Row), id: ctx.id("ctx"), version, changeSummary: a["change_summary"], updateSource: "mcp", createdAt: ctx.now().toISOString() };
        return { id: ctx.ws.context["id"], version, isActive: true };
      },
    },
    restore_context_version: {
      description: "Restore a previous version of the product marketing context. Creates a new context version copying the content from the specified historical version.",
      input: z.object({ version_id: z.string() }),
      handler: (a) => {
        ctx.write("restore_context_version", a);
        if (!ctx.ws.contextHistory.some((v) => v["id"] === a["version_id"])) fail(`Context version '${String(a["version_id"])}' not found.`);
        const version = Number(ctx.ws.context["version"] ?? 1) + 1;
        return { id: ctx.id("ctx"), version, isActive: true };
      },
    },
  };
}

function researchTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const entry = (id: string): Row => ctx.ws.research.find((r) => r["id"] === id) ?? fail(`Research entry '${id}' not found.`);
  const quotesOf = (r: Row): Row[] => (Array.isArray(r["quotes"]) ? (r["quotes"] as Row[]) : []);
  const validate = (field: string, value: unknown, valid: string[]) => {
    if (value !== undefined && !valid.includes(String(value))) fail(`Invalid ${field} '${String(value)}'. Valid values: ${valid.join(", ")}`);
  };
  return {
    list_research_entries: {
      description: "List customer research entries with optional filters. Returns title, source type, contact info, themes, sentiment, and quote count.",
      input: z.object({ source_type: opt(), segment: opt(), stage: opt(), theme: opt(), campaign_id: opt(), campaign_name: opt(), product_signal: z.boolean().optional(), limit: z.number().optional().default(20) }),
      handler: (a) => {
        const campaignId = resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]);
        return ctx.ws.research
          .filter(
            (r) =>
              (!a["source_type"] || r["sourceType"] === a["source_type"]) &&
              (!a["segment"] || contains(r["contactSegment"], String(a["segment"]))) &&
              (!a["stage"] || r["contactStage"] === a["stage"]) &&
              (!a["theme"] || quotesOf(r).some((q) => q["theme"] === a["theme"])) &&
              (!campaignId || r["campaignId"] === campaignId) &&
              (a["product_signal"] === undefined || r["productSignal"] === a["product_signal"]),
          )
          .sort((x, y) => iso(y["createdAt"]).localeCompare(iso(x["createdAt"])))
          .slice(0, Number(a["limit"] ?? 20))
          .map(({ quotes, ...r }) => ({ ...r, campaign: campaignRef(ctx, r["campaignId"]), _count: { quotes: Array.isArray(quotes) ? quotes.length : 0 } }));
      },
    },
    get_research_entry: {
      description: "Get full detail for a research entry including quotes, AI summary, themes, sentiment, and hypothesis signals. Look up by ID or title (case-insensitive partial match).",
      input: z.object({ id: opt(), title: opt() }),
      handler: (a) => {
        let id = a["id"] as string | undefined;
        if (!id && a["title"]) {
          const hits = ctx.ws.research.filter((r) => contains(r["title"], String(a["title"])));
          if (hits.length === 0) fail(`No research entry found matching '${String(a["title"])}'.`);
          if (hits.length > 1) return `Found ${hits.length} entries matching '${String(a["title"])}': ${hits.map((r) => `${String(r["title"])} (${String(r["id"])})`).join(", ")}. Provide the id.`;
          id = String(hits[0]!["id"]);
        }
        if (!id) fail("Either id or title is required.");
        const r = entry(id);
        return { ...r, campaign: campaignRef(ctx, r["campaignId"]), quotes: quotesOf(r) };
      },
    },
    save_research_entry: {
      description: "Save a new customer research entry. AI processing (summary, themes, sentiment, quote extraction) runs automatically in the background.",
      input: z.object({
        title: z.string(), source_type: z.string(), raw_notes: z.string(), contact_name: opt(), contact_company: opt(), contact_segment: opt(),
        contact_stage: opt(), research_date: opt(), campaign_id: opt(), campaign_name: opt(), product_signal: z.boolean().optional(), product_note: opt(),
      }),
      handler: (a) => {
        ctx.write("save_research_entry", a);
        validate("source_type", a["source_type"], SOURCE_TYPES);
        validate("contact_stage", a["contact_stage"], CONTACT_STAGES);
        const id = ctx.id("res");
        const now = ctx.now().toISOString();
        ctx.ws.research.push({
          id, title: a["title"], sourceType: a["source_type"], rawNotes: a["raw_notes"], contactName: a["contact_name"] ?? null, contactCompany: a["contact_company"] ?? null,
          contactSegment: a["contact_segment"] ?? null, contactStage: a["contact_stage"] ?? null, researchDate: a["research_date"] ?? null,
          campaignId: resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]) ?? null, productSignal: a["product_signal"] ?? false, productNote: a["product_note"] ?? null,
          summary: null, sentiment: null, sentimentLocked: false, hypothesisSignals: null, reviewedAt: null, createdBy: "mcp", createdAt: now, updatedAt: now, quotes: [],
        });
        return { entry_id: id, title: a["title"], processing: true, message: "Entry saved. AI is processing summary, themes, quotes in the background." };
      },
    },
    list_quotes: {
      description: "List extracted research quotes (Voice-of-Customer library). Includes parent entry metadata. Featured quotes appear first.",
      input: z.object({ theme: opt(), segment: opt(), featured_only: z.boolean().optional(), limit: z.number().optional().default(50) }),
      handler: (a) =>
        ctx.ws.research
          .flatMap((r) => quotesOf(r).map((q): Row & { researchEntry: Row } => ({ ...q, researchEntry: { id: r["id"], title: r["title"], sourceType: r["sourceType"], researchDate: r["researchDate"] ?? null, contactName: r["contactName"] ?? null, contactCompany: r["contactCompany"] ?? null, contactSegment: r["contactSegment"] ?? null } })))
          .filter((q) => (!a["theme"] || q["theme"] === a["theme"]) && (!a["segment"] || contains(q["segment"] ?? q.researchEntry["contactSegment"], String(a["segment"]))) && (!a["featured_only"] || q["isFeatured"] === true))
          .sort((x, y) => Number(Boolean(y["isFeatured"])) - Number(Boolean(x["isFeatured"])))
          .slice(0, Number(a["limit"] ?? 50)),
    },
    get_linear_payload: {
      description: "Generate a formatted Linear issue payload from a research entry with a product signal. Returns title, description, and entry URL. Does NOT call the Linear API.",
      input: z.object({ entry_id: opt(), entry_title: opt() }),
      handler: (a) => {
        const r = a["entry_id"] ? entry(String(a["entry_id"])) : ctx.ws.research.find((x) => x["productSignal"] && contains(x["title"], String(a["entry_title"] ?? "\u0000"))) ?? fail("Either entry_id or entry_title is required.");
        if (!r["productSignal"]) fail(`Research entry '${String(r["title"])}' does not have a product signal. Flag it first.`);
        const quotes = quotesOf(r).filter((q) => q["theme"] === "feature_gap" || q["isFeatured"]).map((q) => `> "${String(q["quote"])}"`);
        return {
          title: `[Research Signal] ${String(r["productNote"] ?? r["title"]).slice(0, 60)}`,
          description: ["## Product Signal from Research", "", `**Entry:** ${String(r["title"])}`, "", r["productNote"] ? `### Product Note\n${String(r["productNote"])}\n` : "", ...(quotes.length ? ["### Key Quotes", ...quotes] : [])].join("\n"),
          entry_url: `/research/${String(r["id"])}`,
        };
      },
    },
    update_research_entry: {
      description: "Update fields on an existing research entry. Only fields that are provided will be updated. WARNING: raw_notes REPLACES the existing notes entirely — it does not append.",
      input: z.object({ id: z.string(), title: opt(), research_date: opt(), contact_name: opt(), contact_company: opt(), contact_segment: opt(), contact_stage: opt(), sentiment: opt(), product_signal: z.boolean().optional(), product_note: opt(), source_type: opt(), raw_notes: opt() }),
      handler: (a) => {
        ctx.write("update_research_entry", a);
        const r = entry(String(a["id"]));
        validate("sentiment", a["sentiment"], ["positive", "negative", "neutral", "mixed"]);
        validate("contact_stage", a["contact_stage"], CONTACT_STAGES);
        validate("source_type", a["source_type"], SOURCE_TYPES);
        const map: Record<string, string> = { title: "title", research_date: "researchDate", contact_name: "contactName", contact_company: "contactCompany", contact_segment: "contactSegment", contact_stage: "contactStage", sentiment: "sentiment", product_signal: "productSignal", product_note: "productNote", source_type: "sourceType", raw_notes: "rawNotes" };
        for (const [k, col] of Object.entries(map)) if (a[k] !== undefined) r[col] = a[k];
        if (a["sentiment"] !== undefined) r["sentimentLocked"] = true;
        r["updatedAt"] = ctx.now().toISOString();
        return { id: r["id"], title: r["title"], sourceType: r["sourceType"], sentiment: r["sentiment"] ?? null, sentimentLocked: r["sentimentLocked"] ?? false, productSignal: r["productSignal"] ?? false, contactName: r["contactName"] ?? null, contactCompany: r["contactCompany"] ?? null, updatedAt: r["updatedAt"] };
      },
    },
    delete_research_entry: {
      description: "Permanently delete a research entry and all its associated quotes. This action cannot be undone.",
      input: z.object({ id: z.string() }),
      handler: (a) => {
        ctx.write("delete_research_entry", a);
        const r = entry(String(a["id"]));
        ctx.ws.research = ctx.ws.research.filter((x) => x !== r);
        const n = quotesOf(r).length;
        return `Deleted research entry '${String(r["title"])}' and ${n} associated quote${n === 1 ? "" : "s"}.`;
      },
    },
    update_quote: {
      description: "Update a research quote's theme. Featuring is deliberately not available here: a person decides which quotes are featured.",
      input: z.object({ quote_id: z.string(), theme: opt() }),
      handler: (a) => {
        ctx.write("update_quote", a);
        const q = ctx.ws.research.flatMap(quotesOf).find((x) => x["id"] === a["quote_id"]) ?? fail(`Research quote '${String(a["quote_id"])}' not found.`);
        validate("theme", a["theme"], THEMES);
        if (a["theme"] !== undefined) q["theme"] = a["theme"];
        return q;
      },
    },
    delete_quote: {
      description: "Permanently delete a research quote.",
      input: z.object({ quote_id: z.string() }),
      handler: (a) => {
        ctx.write("delete_quote", a);
        const r = ctx.ws.research.find((x) => quotesOf(x).some((q) => q["id"] === a["quote_id"])) ?? fail(`Research quote '${String(a["quote_id"])}' not found.`);
        r["quotes"] = quotesOf(r).filter((q) => q["id"] !== a["quote_id"]);
        return `Deleted quote ${String(a["quote_id"])}.`;
      },
    },
  };
}

function artifactTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const own = (id: string): Row => ctx.ws.artifacts.find((x) => x["id"] === id) ?? fail(`No artifact found with ID '${id}'.`);
  return {
    list_artifacts: {
      description: "List artifacts with optional filtering.",
      input: z.object({ campaign_id: opt(), campaign_name: opt(), type: opt(), status: z.enum(ARTIFACT_STATUSES).optional(), limit: z.number().optional().default(20) }),
      handler: (a) => {
        const campaignId = resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]);
        return allArtifacts(ctx)
          .filter((x) => (!campaignId || x["campaignId"] === campaignId) && (!a["type"] || x["type"] === a["type"]) && (!a["status"] || x["status"] === a["status"]))
          .slice(0, Number(a["limit"] ?? 20))
          .map((x) => ({ id: x["id"], title: x["title"], type: x["type"], status: x["status"], campaign: campaignRef(ctx, x["campaignId"])?.["name"], skill_used: x["skillUsed"] ?? null, created_at: x["createdAt"] }));
      },
    },
    get_artifact: {
      description: "Get the full content and metadata of a specific artifact including its performance log entries.",
      input: z.object({ artifact_id: opt(), title: opt() }),
      handler: (a) => {
        if (!a["artifact_id"] && !a["title"]) fail("Provide either artifact_id or title.");
        if (a["artifact_id"]) return artifactDetail(ctx, allArtifacts(ctx).find((x) => x["id"] === a["artifact_id"]) ?? fail(`No artifact found with ID '${String(a["artifact_id"])}'.`));
        const hits = allArtifacts(ctx).filter((x) => contains(x["title"], String(a["title"])));
        if (hits.length === 0) fail(`No artifact found matching '${String(a["title"])}'.`);
        if (hits.length > 1) return `Found ${hits.length} artifacts matching '${String(a["title"])}': ${hits.slice(0, 5).map((x) => `${String(x["title"])} (${String(x["id"])})`).join(", ")}${hits.length > 5 ? ` … and ${hits.length - 5} more` : ""}. Provide the artifact_id.`;
        return artifactDetail(ctx, hits[0]!);
      },
    },
    save_artifact: {
      description: "Save a new artifact to the artifact library. A rubric's content is the rubric JSON (see get_rubric).",
      input: z.object({ title: z.string(), type: z.enum(ARTIFACT_TYPES), content: z.string(), campaign_id: opt(), campaign_name: opt(), tags: z.array(z.string()).optional(), skill_used: opt() }),
      handler: (a) => {
        ctx.write("save_artifact", a);
        if (a["type"] === "rubric") {
          let body: Row;
          try {
            body = JSON.parse(String(a["content"]).replace(/^```(?:json)?\s*\n|\n```\s*$/g, "")) as Row;
          } catch {
            fail("A rubric body is JSON: output_type, dimensions, sure_yes, sure_no, high, low, shape_prompt.");
          }
          if (!Array.isArray(body["dimensions"]) || !body["output_type"]) fail("output_type is a slug matching the skill output, e.g. \"content-draft\"; dimensions needs at least one dimension.");
        }
        const now = ctx.now().toISOString();
        const row: Row = {
          id: ctx.id("art"), title: a["title"], type: a["type"], content: a["content"], status: "draft", skillUsed: a["skill_used"] ?? null,
          campaignId: resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"], true) ?? null, sessionId: null, contextVersionId: ctx.ws.context["id"] ?? null,
          version: 1, parentArtifactId: null, score: null, tags: a["tags"] ?? [], createdBy: "mcp", createdAt: now, updatedAt: now,
        };
        if (a["type"] === "rubric") ctx.ws.rubrics.unshift({ ...(JSON.parse(String(a["content"])) as Row), artifact_id: row["id"], title: a["title"], created_at: now });
        else ctx.ws.artifacts.push(row);
        return row;
      },
    },
    update_artifact: {
      description: "Update an artifact's content, title, tags, score or campaign. The artifact is edited in place — it keeps its ID and its status — and the previous content is saved to its version history.",
      input: z.object({
        artifact_id: z.string(), title: opt(), content: opt(), tags: z.array(z.string()).optional(),
        score: z.object({ value: z.number(), max: z.number(), rubric_output_type: z.string(), reason: z.string().optional(), sure_no_hits: z.array(z.string()).optional() }).optional(),
        campaign_id: opt(), campaign_name: opt(),
      }),
      handler: (a) => {
        ctx.write("update_artifact", a);
        const x = own(String(a["artifact_id"]));
        for (const k of ["title", "content", "tags"]) if (a[k] !== undefined) x[k] = a[k];
        if (a["score"]) x["score"] = { ...(a["score"] as Row), scored_by: "mcp", scored_at: ctx.now().toISOString() };
        const campaignId = resolveCampaignId(ctx, a["campaign_id"], a["campaign_name"]);
        if (campaignId) x["campaignId"] = campaignId;
        if (a["content"] !== undefined) x["version"] = Number(x["version"] ?? 1) + 1;
        x["updatedAt"] = ctx.now().toISOString();
        return artifactDetail(ctx, x);
      },
    },
    update_artifact_status: {
      description: "Update the status of an artifact. When set to live, automatically creates a close-the-loop reminder.",
      input: z.object({ artifact_id: z.string(), status: z.enum(ARTIFACT_STATUSES) }),
      handler: (a) => {
        ctx.write("update_artifact_status", a);
        const x = own(String(a["artifact_id"]));
        x["status"] = a["status"];
        x["updatedAt"] = ctx.now().toISOString();
        return x;
      },
    },
    archive_artifact: {
      description: "Archive an artifact by ID. Sets status to 'archived'. The artifact remains in the database and can be filtered out of list results.",
      input: z.object({ artifact_id: z.string() }),
      handler: (a) => {
        ctx.write("archive_artifact", a);
        const x = ctx.ws.artifacts.find((y) => y["id"] === a["artifact_id"]) ?? fail(`Artifact ${String(a["artifact_id"])} not found.`);
        x["status"] = "archived";
        return `Archived artifact '${String(x["title"])}' (${String(x["id"])}).`;
      },
    },
    delete_artifact: {
      description: "Permanently delete an artifact. Child versions and linked performance logs/content pieces are detached (FK nulled). This cannot be undone.",
      input: z.object({ artifact_id: z.string() }),
      handler: (a) => {
        ctx.write("delete_artifact", a);
        const x = ctx.ws.artifacts.find((y) => y["id"] === a["artifact_id"]) ?? fail(`Artifact '${String(a["artifact_id"])}' not found.`);
        ctx.ws.artifacts = ctx.ws.artifacts.filter((y) => y !== x);
        return `Deleted artifact '${String(x["title"])}' (${String(x["id"])}).`;
      },
    },
    get_rubric: rubricTool(ctx),
  };
}

function competitorTools(ctx: StoreCtx): Record<string, ToolSpec> {
  const find = (id: string): Row => ctx.ws.competitors.find((c) => c["id"] === id) ?? fail("Competitor not found");
  const pages = z.array(z.object({ surface: z.enum(SURFACES), url: z.string() })).optional();
  const intel = (): Row => ({ cadence: "weekly", optedInAt: "2026-08-04T10:00:00.000Z", optedInBy: "user_tessa", ...(ctx.ws.settings.competitiveIntel ?? {}) });
  return {
    list_competitors: {
      description: "List the competitors this workspace watches, with each one's last scan, what changed on it, the standing watch list and the id of the brief artifact produced. Reading costs nothing.",
      handler: () => ({
        competitors: ctx.ws.competitors.map((c) => ({
          id: c["id"], name: c["name"], homepageUrl: c["homepageUrl"] ?? null, isActive: c["isActive"] ?? true,
          watchedPages: Array.isArray(c["watchedPages"]) ? (c["watchedPages"] as unknown[]).length : 0, lastScanAt: c["lastScanAt"] ?? null,
          watchList: Array.isArray(c["watchList"]) ? (c["watchList"] as Row[]).map((w) => (typeof w === "string" ? w : w["text"])) : [], latest: c["latest"] ?? null,
        })),
        limits: { competitors: 10, pagesPerCompetitor: 8 },
      }),
    },
    get_competitor: {
      description: "Get the full profile of one watched competitor from its latest scan: the per-surface extraction, the field-level change log with before and after values, the watch list and the score history.",
      input: z.object({ competitor_id: z.string() }),
      handler: (a) => find(String(a["competitor_id"])),
    },
    add_competitor: {
      description: "Start watching a competitor. Supply the homepage and, optionally, the specific pages to watch as {surface, url} pairs; with none supplied the obvious surfaces are discovered from the homepage navigation.",
      input: z.object({ name: z.string(), homepage_url: z.string(), pages }),
      handler: (a) => {
        ctx.write("add_competitor", a);
        if (!/^https:\/\//.test(String(a["homepage_url"]))) fail("homepage_url must be a public https URL.");
        const watched = (a["pages"] as Row[] | undefined) ?? [{ surface: "homepage", url: a["homepage_url"] }, { surface: "pricing", url: `${String(a["homepage_url"]).replace(/\/$/, "")}/pricing` }];
        const row: Row = { id: ctx.id("cmp"), name: a["name"], homepageUrl: a["homepage_url"], isActive: true, watchedPages: watched, lastScanAt: null, watchList: [], latest: null };
        ctx.ws.competitors.push(row);
        return `Now watching ${String(a["name"])} (id: ${String(row["id"])}) across ${watched.length} surfaces: ${watched.map((p) => p["surface"]).join(", ")}.\nA baseline scan is running now and will appear on the competitor shortly; the comparison brief arrives from the next scheduled scan.`;
      },
    },
    run_competitor_scan: {
      description: "Run the scheduled competitor scan now. Scans only competitors the workspace's cadence (weekly or monthly) says are already due — it runs the schedule early, it does not override it.",
      input: z.object({ competitor_id: opt() }),
      handler: () => (ctx.ws.competitors.length === 0 ? "No competitors are being watched yet. Add one with add_competitor." : "Nothing is due yet: every competitor was scanned within the weekly cadence. The next scan is due Monday."),
    },
    update_competitor: {
      description: "Edit a competitor this workspace already watches: rename it, correct its homepage URL, pause or resume it, or replace the list of watched pages. Costs nothing.",
      input: z.object({ competitor_id: z.string(), name: opt(), homepage_url: opt(), is_active: z.boolean().optional(), pages }),
      handler: (a) => {
        ctx.write("update_competitor", a);
        const c = find(String(a["competitor_id"]));
        if (a["name"] === undefined && a["homepage_url"] === undefined && a["is_active"] === undefined && a["pages"] === undefined) fail("Nothing to change. Supply a name, a homepage_url, is_active or pages.");
        if (a["name"] !== undefined) c["name"] = a["name"];
        if (a["homepage_url"] !== undefined) c["homepageUrl"] = a["homepage_url"];
        if (a["is_active"] !== undefined) c["isActive"] = a["is_active"];
        if (a["pages"] !== undefined) c["watchedPages"] = a["pages"];
        const watched = (c["watchedPages"] as Row[] | undefined) ?? [];
        return `Updated ${String(c["name"])} (id: ${String(c["id"])}). Watching ${watched.length} page(s): ${watched.map((p) => p["surface"]).join(", ")}.`;
      },
    },
    remove_competitor: {
      description: "Stop watching a competitor. Its snapshots and briefs-in-progress go with it.",
      input: z.object({ competitor_id: z.string() }),
      handler: (a) => {
        ctx.write("remove_competitor", a);
        const c = find(String(a["competitor_id"]));
        ctx.ws.competitors = ctx.ws.competitors.filter((x) => x !== c);
        return `No longer watching ${String(c["name"])}. Adding another competitor still spends one of the workspace's daily adds.`;
      },
    },
    get_competitive_intel: {
      description: "Read this workspace's competitor-scanning schedule: the cadence (off, monthly or weekly), when it was first switched on and by whom. Reading costs nothing.",
      handler: () => {
        const s = intel();
        return { ...s, label: String(s["cadence"]).replace(/^./, (c) => c.toUpperCase()), agentMayEnable: false, note: s["cadence"] === "off" ? "Only an admin can turn competitor scanning on, in Settings → Competitors." : "An agent may move between monthly and weekly, or turn scanning off." };
      },
    },
    set_competitive_intel: {
      description: "Change how often this workspace re-scans its competitors: monthly, weekly, or off. An agent may move between monthly and weekly and may turn scanning OFF, but CANNOT turn it on when it is off.",
      input: z.object({ cadence: z.enum(["off", "monthly", "weekly"]) }),
      handler: (a) => {
        ctx.write("set_competitive_intel", a);
        const before = intel();
        if (before["cadence"] === "off" && a["cadence"] !== "off") fail("Competitor scanning is off. Only an admin can turn it on, in Settings → Competitors.");
        ctx.ws.settings = { ...ctx.ws.settings, competitiveIntel: { ...before, cadence: a["cadence"] } };
        return a["cadence"] === "off" ? "Competitor scanning is now off." : `Competitor scanning is now ${String(a["cadence"])}.`;
      },
    },
  };
}

function sessionAndIntegrationTools(ctx: StoreCtx): Record<string, ToolSpec> {
  return {
    list_sessions: {
      description: "List recent Quiver AI sessions with mode, title, and linked campaign.",
      input: z.object({ mode: z.enum(["strategy", "create", "feedback", "analyze", "optimize"]).optional(), campaign_id: opt(), limit: z.number().optional().default(10) }),
      handler: (a) =>
        ctx.ws.sessions
          .filter((s) => (!a["mode"] || s["mode"] === a["mode"]) && (!a["campaign_id"] || s["campaignId"] === a["campaign_id"]))
          .slice(0, Number(a["limit"] ?? 10))
          .map((s) => ({ id: s["id"], title: s["title"], mode: s["mode"], campaign: campaignRef(ctx, s["campaignId"])?.["name"], createdAt: s["createdAt"], updatedAt: s["updatedAt"] })),
    },
    get_session: {
      description: "Get the full message history and metadata for a specific Quiver session.",
      input: z.object({ session_id: z.string() }),
      handler: (a) => ctx.ws.sessions.find((s) => s["id"] === a["session_id"]) ?? fail(`No session found with ID '${String(a["session_id"])}'.`),
    },
    delete_session: {
      description: "Permanently delete a session. Attached artifacts survive with their sessionId cleared.",
      input: z.object({ session_id: z.string() }),
      handler: (a) => {
        ctx.write("delete_session", a);
        const s = ctx.ws.sessions.find((x) => x["id"] === a["session_id"]) ?? fail(`Session '${String(a["session_id"])}' not found.`);
        ctx.ws.sessions = ctx.ws.sessions.filter((x) => x !== s);
        return `Deleted session '${String(s["title"] ?? s["id"])}'.`;
      },
    },
    get_integrations: {
      description: "Read the workspace integrations config: for each category (crm, analytics, email, tracker, …) the tool the workspace uses and the field mapping from the names skills use to the names in that tool. An adapter reads this before calling a tool.",
      input: z.object({ category: z.string().trim().min(1).max(40).optional() }),
      handler: (a) => {
        if (!a["category"]) return ctx.ws.integrations;
        const entry = ctx.ws.integrations[String(a["category"])] as Row | undefined;
        return entry ? { category: a["category"], configured: true, ...entry } : { category: a["category"], configured: false };
      },
    },
    set_integrations: {
      description: "Set (or remove) one category of the workspace integrations config: the tool used for it and its field mapping. Members only. Never put credentials here.",
      input: z.object({ category: z.string().trim().min(1).max(40), tool: z.string().trim().min(1).max(40).optional(), fields: z.record(z.string(), z.string()).optional(), remove: z.boolean().optional() }),
      handler: (a) => {
        ctx.write("set_integrations", a);
        const next = { ...ctx.ws.integrations };
        if (a["remove"]) delete next[String(a["category"])];
        else if (!a["tool"]) fail("Provide tool, or remove: true.");
        else next[String(a["category"])] = { tool: a["tool"], fields: a["fields"] ?? {} };
        ctx.ws.integrations = next;
        return next;
      },
    },
  };
}

export function libraryTools(ctx: StoreCtx): Record<string, ToolSpec> {
  return { ...contextTools(ctx), ...researchTools(ctx), ...artifactTools(ctx), ...competitorTools(ctx), ...sessionAndIntegrationTools(ctx) };
}
