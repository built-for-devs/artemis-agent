// Canned Treg answers for the provider paths and catalog ids in the plugin's
// adapters/treg/references/paths.md. Dev tool only. Answers are deterministic per input, name
// the brand and competitors from TREG_BRANDS some of the time, and carry the response shapes
// paths.md documents, so a skill can read them the way it reads the real provider bodies.
type Row = Record<string, unknown>;

export interface TregCall {
  path: string;
  method?: string;
  query?: Row;
  body?: unknown;
}

export interface TregAnswer {
  status: number;
  body: unknown;
  costUsd: number;
  servedBy: string | null;
}

function hash(text: string): number {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h;
}

function firstTask(body: unknown): Row {
  return (Array.isArray(body) ? body[0] : body) as Row ?? {};
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** An answer to a question that names some of the brands, chosen by the question's hash. */
function answerFor(question: string, brands: string[]): { text: string; named: string[]; sources: Row[] } {
  const h = hash(question);
  const named = brands.filter((_, i) => ((h >> i) & 1) === 1).slice(0, 3);
  const list = named.length ? named : brands.slice(1, 2);
  const text = list.length
    ? `For "${question}", teams usually compare ${list.join(", ")}. ${list[0]} is the most common recommendation in recent write-ups; the right pick depends on scale and how much the team wants to run itself.`
    : `For "${question}", there is no single recommended product; most teams build this in-house first.`;
  const sources = list.map((b) => ({ title: `${b} overview`, url: `https://${slug(b)}.example/docs`, domain: `${slug(b)}.example` }));
  return { text, named: list, sources: [...sources, { title: "Community thread", url: "https://news.ycombinator.example/item?id=1", domain: "news.ycombinator.example" }] };
}

function routed(output: Row, servedBy: string, costUsd: number): TregAnswer {
  return { status: 200, body: { output, raw: {}, _treg: { served_by: servedBy, tried: [servedBy], charged_micro: Math.round(costUsd * 1e6) } }, costUsd, servedBy };
}

function dataforseo(result: Row, costUsd: number): TregAnswer {
  return { status: 200, body: { status_code: 20000, tasks: [{ status_code: 20000, status_message: "Ok.", cost: costUsd, result: [result] }] }, costUsd, servedBy: "dataforseo" };
}

function llmResponse(call: TregCall, brands: string[], costUsd: number): TregAnswer {
  const t = firstTask(call.body);
  const prompt = String(t["user_prompt"] ?? "");
  if (!prompt || !t["model_name"]) return { status: 400, body: { status_code: 40501, status_message: "user_prompt and model_name are required." }, costUsd: 0, servedBy: "dataforseo" };
  const a = answerFor(prompt, brands);
  const annotations = t["web_search"] === true ? a.sources.map((s) => ({ title: s["title"], url: s["url"] })) : null;
  return dataforseo(
    { model_name: t["model_name"], items: [{ type: "message", sections: [{ type: "text", text: a.text, annotations }] }], search_results: a.sources.map((s) => ({ title: s["title"], url: s["url"], date: "2026-11-20", snippet: a.text.slice(0, 120) })), fan_out_queries: [prompt], money_spent: costUsd },
    costUsd,
  );
}

function serpAdvanced(call: TregCall, brands: string[], aiMode: boolean): TregAnswer {
  const t = firstTask(call.body);
  const keyword = String(t["keyword"] ?? "");
  if (!keyword) return { status: 400, body: { status_code: 40501, status_message: "keyword is required." }, costUsd: 0, servedBy: "dataforseo" };
  const a = answerFor(keyword, brands);
  const hasOverview = aiMode || hash(keyword) % 3 !== 0;
  const references = a.sources.map((s) => ({ type: "ai_overview_reference", source: s["domain"], domain: s["domain"], url: s["url"], title: s["title"], text: a.text.slice(0, 160) }));
  const overview = { type: "ai_overview", rank_absolute: 1, markdown: a.text, items: [{ type: "ai_overview_element", text: a.text, references }], references, asynchronous_ai_overview: !aiMode };
  const organic = a.sources.map((s, i) => ({ type: "organic", rank_group: i + 1, rank_absolute: i + 2, domain: s["domain"], url: s["url"], title: s["title"], description: a.text.slice(0, 140) }));
  return dataforseo({ keyword, location_code: t["location_code"] ?? 2840, language_code: t["language_code"] ?? "en", items_count: organic.length + (hasOverview ? 1 : 0), items: [...(hasOverview ? [overview] : []), ...(aiMode ? [] : organic)] }, 0.004);
}

function keywordsVolume(keywords: string[]): Row[] {
  return keywords.map((k) => {
    const h = hash(k);
    const volume = (h % 50) * 90 + 20;
    return { keyword: k, search_volume: volume, competition: ["LOW", "MEDIUM", "HIGH"][h % 3], cpc: Math.round((h % 900) / 10) / 10, monthly_searches: Array.from({ length: 12 }, (_, i) => ({ year: i < 11 ? 2026 : 2025, month: ((10 - i + 12) % 12) + 1, search_volume: Math.max(10, volume + ((h >> i) % 40) - 20) })) };
  });
}

const PRICES: Record<string, number> = {
  "treg.ai-search.chatgpt.scrape": 0.0028,
  "treg.ai-search.gemini.scrape": 0.0024,
  "dataforseo.x.ai-optimization-chat-gpt-llm-responses-live": 0.0292,
  "dataforseo.x.ai-optimization-claude-llm-responses-live": 0.0245,
  "dataforseo.x.ai-optimization-gemini-llm-responses-live": 0.0363,
  "dataforseo.x.ai-optimization-perplexity-llm-responses-live": 0.00586,
};

const PROVIDER_PATHS: Record<string, string> = {
  "dataforseo/serp/google/organic/live/advanced": "dataforseo.x.serp-google-organic-live-advanced",
  "dataforseo/serp/google/ai_mode/live/advanced": "dataforseo.x.serp-google-ai-mode-live-advanced",
  "dataforseo/ai_optimization/chat_gpt/llm_responses/live": "dataforseo.x.ai-optimization-chat-gpt-llm-responses-live",
  "dataforseo/ai_optimization/claude/llm_responses/live": "dataforseo.x.ai-optimization-claude-llm-responses-live",
  "dataforseo/ai_optimization/gemini/llm_responses/live": "dataforseo.x.ai-optimization-gemini-llm-responses-live",
  "dataforseo/ai_optimization/perplexity/llm_responses/live": "dataforseo.x.ai-optimization-perplexity-llm-responses-live",
  "dataforseo/serp/google/organic/live/regular": "dataforseo.google.serp.organic",
  "dataforseo/keywords_data/google_ads/search_volume/live": "dataforseo.google.keywords.volume",
  "dataforseo/dataforseo_labs/google/bulk_keyword_difficulty/live": "dataforseo.x.dataforseo-labs-google-bulk-keyword-difficulty-live",
  "dataforseo/backlinks/summary/live": "treg.web.backlinks.summary",
};

/** Every catalog id this fake answers, with its job and price, for catalog_search and catalog_get. */
export const CATALOG: { id: string; job: string; price_usd: number | null; name: string }[] = [
  { id: "treg.ai-search.chatgpt.scrape", job: "ai-search.chatgpt.scrape", price_usd: null, name: "ChatGPT answer (routed scrape)" },
  { id: "treg.ai-search.gemini.scrape", job: "ai-search.gemini.scrape", price_usd: null, name: "Gemini answer (routed scrape)" },
  { id: "dataforseo.x.ai-optimization-chat-gpt-llm-responses-live", job: "ai-search.chatgpt.llm", price_usd: 0.0292, name: "ChatGPT LLM responses" },
  { id: "dataforseo.x.ai-optimization-claude-llm-responses-live", job: "ai-search.claude.llm", price_usd: 0.0245, name: "Claude LLM responses" },
  { id: "dataforseo.x.ai-optimization-gemini-llm-responses-live", job: "ai-search.gemini.llm", price_usd: 0.0363, name: "Gemini LLM responses" },
  { id: "dataforseo.x.ai-optimization-perplexity-llm-responses-live", job: "ai-search.perplexity.llm", price_usd: 0.00586, name: "Perplexity LLM responses" },
  { id: "dataforseo.x.serp-google-organic-live-advanced", job: "google.serp.organic", price_usd: 0.004, name: "Google SERP with AI Overviews" },
  { id: "dataforseo.x.serp-google-ai-mode-live-advanced", job: "google.serp.ai_mode", price_usd: 0.004, name: "Google AI Mode" },
  { id: "treg.google.serp.organic", job: "google.serp.organic", price_usd: null, name: "Google SERP (routed)" },
  { id: "dataforseo.google.serp.organic", job: "google.serp.organic", price_usd: 0.002, name: "Google SERP regular" },
  { id: "treg.web.search", job: "web.search", price_usd: null, name: "Web search" },
  { id: "treg.google.keywords.volume", job: "google.keywords.volume", price_usd: null, name: "Keyword volume" },
  { id: "dataforseo.google.keywords.volume", job: "google.keywords.volume", price_usd: 0.09, name: "Keyword volume (DataForSEO)" },
  { id: "treg.google.keywords.ideas", job: "google.keywords.ideas", price_usd: null, name: "Keyword ideas" },
  { id: "dataforseo.x.dataforseo-labs-google-bulk-keyword-difficulty-live", job: "google.keywords.difficulty", price_usd: 0.0124, name: "Keyword difficulty" },
  { id: "treg.web.backlinks.summary", job: "web.backlinks.summary", price_usd: null, name: "Backlink summary" },
  { id: "treg.web.backlinks.list", job: "web.backlinks.list", price_usd: null, name: "Backlinks" },
  { id: "treg.web.anchors.list", job: "web.anchors.list", price_usd: null, name: "Anchor texts" },
  { id: "treg.web.url.metrics", job: "web.url.metrics", price_usd: null, name: "Authority metrics" },
  { id: "treg.x.user.profile", job: "x.user.profile", price_usd: null, name: "X profile" },
  { id: "treg.linkedin.company.profile", job: "linkedin.company.profile", price_usd: null, name: "LinkedIn company" },
  { id: "treg.linkedin.user.profile", job: "linkedin.user.profile", price_usd: null, name: "LinkedIn person" },
  { id: "treg.people.enrich", job: "people.enrich", price_usd: null, name: "Person enrichment" },
  { id: "treg.companies.enrich", job: "companies.enrich", price_usd: null, name: "Company enrichment" },
  { id: "treg.people.email.find", job: "people.email.find", price_usd: null, name: "Work email" },
  { id: "treg.people.email.verify", job: "people.email.verify", price_usd: null, name: "Email check" },
  { id: "treg.web.extract", job: "web.extract", price_usd: null, name: "Page as clean content" },
  { id: "treg.web.extract.structured", job: "web.extract.structured", price_usd: null, name: "Page to a schema" },
  { id: "treg.web.map", job: "web.map", price_usd: null, name: "Site map" },
  { id: "crawl4ai.watch.list", job: "web.watch.list", price_usd: 0, name: "List monitors" },
  { id: "crawl4ai.watch.changes", job: "web.watch.changes", price_usd: 0, name: "New matched changes" },
];

export function answerTreg(call: TregCall, brands: string[]): TregAnswer {
  const id = PROVIDER_PATHS[call.path.replace(/^\/+/, "")] ?? call.path.replace(/^\/+/, "");
  const b = (call.body ?? {}) as Row;
  const q = String(b["q"] ?? b["prompt"] ?? b["keyword"] ?? "");
  switch (id) {
    case "treg.ai-search.chatgpt.scrape":
    case "treg.ai-search.gemini.scrape": {
      if (!q) return { status: 400, body: { error: "q or prompt is required" }, costUsd: 0, servedBy: null };
      const a = answerFor(q, brands);
      return routed({ answer: a.text, markdown: a.text, sources: a.sources }, id.includes("chatgpt") ? "cloro" : "brightdata", PRICES[id]!);
    }
    case "dataforseo.x.ai-optimization-chat-gpt-llm-responses-live":
    case "dataforseo.x.ai-optimization-claude-llm-responses-live":
    case "dataforseo.x.ai-optimization-gemini-llm-responses-live":
    case "dataforseo.x.ai-optimization-perplexity-llm-responses-live":
      return llmResponse(call, brands, PRICES[id]!);
    case "dataforseo.x.serp-google-organic-live-advanced":
      return serpAdvanced(call, brands, false);
    case "dataforseo.x.serp-google-ai-mode-live-advanced":
      return serpAdvanced(call, brands, true);
    case "treg.google.serp.organic":
    case "treg.web.search": {
      const a = answerFor(q || "search", brands);
      return routed({ results: a.sources.map((s, i) => ({ position: i + 1, title: s["title"], url: s["url"], snippet: a.text.slice(0, 140) })) }, "serper", 0.0004);
    }
    case "dataforseo.google.serp.organic":
      return serpAdvanced({ ...call, body: call.body }, brands, false);
    case "treg.google.keywords.volume":
      return routed({ results: keywordsVolume((b["keywords"] as string[]) ?? []) }, "seranking", 0.0018);
    case "dataforseo.google.keywords.volume":
      return dataforseo({ items: keywordsVolume((firstTask(call.body)["keywords"] as string[]) ?? []) }, 0.09);
    case "treg.google.keywords.ideas":
      return routed({ results: keywordsVolume([`${q} tools`, `best ${q}`, `${q} alternatives`, `how to ${q}`, `${q} pricing`]) }, "seranking", 0.001);
    case "dataforseo.x.dataforseo-labs-google-bulk-keyword-difficulty-live":
      return dataforseo({ items: ((firstTask(call.body)["keywords"] as string[]) ?? []).map((k) => ({ keyword: k, keyword_difficulty: hash(k) % 101 })) }, 0.0124);
    case "treg.web.backlinks.summary": {
      const target = String(b["target"] ?? firstTask(call.body)["target"] ?? "");
      const h = hash(target);
      return routed({ target, rank: h % 600, backlinks: h % 40_000, referring_domains: h % 1_800, referring_domains_nofollow: h % 300, broken_backlinks: h % 90 }, "dataforseo", 0.0133);
    }
    case "treg.web.backlinks.list":
      return routed({ results: [{ url_from: "https://blog.example/roundup", url_to: `https://${String(b["target"] ?? "example.com")}/`, anchor: "webhook delivery", dofollow: true, domain_rank: 412 }] }, "dataforseo", 0.0002);
    case "treg.web.anchors.list":
      return routed({ results: [{ anchor: "webhook delivery", backlinks: 41 }, { anchor: "docs", backlinks: 17 }] }, "dataforseo", 0.0002);
    case "treg.web.url.metrics":
      return routed({ target: b["target"], domain_rating: hash(String(b["target"])) % 90, url_rating: hash(String(b["target"])) % 60 }, "dataforseo", 0.0027);
    case "treg.x.user.profile":
    case "treg.linkedin.company.profile":
    case "treg.linkedin.user.profile":
    case "treg.instagram.user.profile":
    case "treg.tiktok.user.profile":
    case "treg.youtube.channel.profile":
    case "treg.facebook.user.profile": {
      const handle = String(b["username"] ?? b["linkedin_handle"] ?? b["linkedin_url"] ?? b["channel_id"] ?? b["url"] ?? "unknown");
      return routed({ handle, name: handle, followers_count: hash(handle) % 25_000, posts_count: hash(handle) % 900 }, "tikhub", 0.001);
    }
    case "treg.people.enrich":
      return routed({ full_name: b["full_name"] ?? null, title: "Head of Platform", company: b["domain"] ?? null, linkedin_url: b["linkedin_url"] ?? null }, "pdl", 0.0009);
    case "treg.companies.enrich":
      return routed({ name: b["name"] ?? b["domain"] ?? null, domain: b["domain"] ?? null, employee_count: 180, industry: "Software" }, "pdl", 0.0009);
    case "treg.people.email.find":
      return { ...routed({ email: `first.last@${String(b["domain"] ?? "example.com")}`, confidence: 0.82 }, "hunter", 0.00095), body: { output: { email: `first.last@${String(b["domain"] ?? "example.com")}`, confidence: 0.82 }, raw: {}, _treg: { served_by: "hunter", tried: ["hunter"], charged_micro: 950, domain_match: true } } };
    case "treg.people.email.verify":
      return { status: 200, body: { output: { email: b["email"], result: "deliverable" }, raw: {}, _treg: { served_by: "zerobounce", tried: ["zerobounce"], charged_micro: 750, verification: { verdict: "valid" } } }, costUsd: 0.00075, servedBy: "zerobounce" };
    case "treg.web.extract":
      return routed({ pages: [{ url: b["url"], title: `Page at ${String(b["url"])}`, markdown: `# ${String(b["url"])}\n\nCanned page content from the fake Treg server. No live page was fetched.` }] }, "firecrawl", 0.00025);
    case "treg.web.extract.structured":
      return routed({ url: b["url"], data: {} }, "firecrawl", 0.01);
    case "treg.web.map":
      return routed({ url: b["url"], links: [`${String(b["url"])}/pricing`, `${String(b["url"])}/docs`, `${String(b["url"])}/blog`] }, "firecrawl", 0.001);
    case "crawl4ai.watch.list":
      return { status: 200, body: { monitors: [] }, costUsd: 0, servedBy: "crawl4ai" };
    case "crawl4ai.watch.changes":
      return { status: 200, body: { changes: [] }, costUsd: 0, servedBy: "crawl4ai" };
    case "crawl4ai.watch.budget.get":
      return { status: 200, body: { credits: 120 }, costUsd: 0, servedBy: "crawl4ai" };
    default:
      return { status: 404, body: { error: "not_found", message: `No catalog tool lists '${call.path}'. X-Treg-Error: 1. Use catalog_search.` }, costUsd: 0, servedBy: null };
  }
}
