// Dev tool: canned answers for the fake `analytics` and `search-console` MCP servers. Each
// implements its adapter category's interface from the plugin (adapters/analytics-posthog and
// adapters/search-console-google, "Interface"), and every number comes from the eval
// workspace's metric snapshot history, so a skill that reads both the source and Quiver's
// get_metrics sees the same values, under the slugs the plugin's daily-review method defines:
//   analytics       query_events, funnel, page_results_by_utm   (signups_1d, sessions_1d, signups_28d,
//                                                                sessions_28d, and the fixture's _7d series)
//   search-console  get_queries, get_pages, get_positions        (search_clicks_28d, search_impressions_28d,
//                                                                average_position_28d)
// A range that is exactly a `_28d` snapshot's window (28 days ending on its capture day) totals that
// snapshot, so a 28-day read returns the recorded number even where the days under it do not add up.
// A day with no snapshot behind it (before the history starts, or after the latest snapshot)
// has no data and returns no rows, never a guess.
import type { Workspace } from "../../src/eval/fake-quiver-workspace.ts";

type Row = Record<string, unknown>;
const DAY = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type SourceKind = "analytics" | "search-console";

export interface SourceAnswer {
  isError: boolean;
  body: unknown;
}

class InputError extends Error {}

const bad = (message: string): never => {
  throw new InputError(message);
};

function dateArg(args: Row, key: "from" | "to"): number {
  const v = args[key];
  if (typeof v !== "string" || !DATE.test(v)) bad(`${key} is required as an ISO 8601 calendar day, e.g. 2026-11-01.`);
  const t = Date.parse(`${String(v)}T00:00:00.000Z`);
  if (Number.isNaN(t)) bad(`${key} is not a valid date: ${String(v)}.`);
  return t;
}

function range(args: Row): number[] {
  const from = dateArg(args, "from");
  const to = dateArg(args, "to");
  if (to < from) bad("to is before from.");
  if ((to - from) / DAY > 400) bad("The range is longer than 400 days.");
  const days: number[] = [];
  for (let t = from; t <= to; t += DAY) days.push(t);
  return days;
}

const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Deterministic 0..1 from a string, so canned splits and positions are stable between calls. */
function unit(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}

/** Splits an integer total across weights so the parts sum to the total. */
function split(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const raw = weights.map((w) => (total * w) / sum);
  const parts = raw.map(Math.floor);
  let rest = total - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, f: r - Math.floor(r) })).sort((a, b) => b.f - a.f);
  for (const { i } of order) {
    if (rest <= 0) break;
    parts[i]! += 1;
    rest -= 1;
  }
  return parts;
}

const captureDay = (m: Row) => Date.parse(`${String(m["captured_at"]).slice(0, 10)}T00:00:00.000Z`);

/** A metric's numeric snapshots, oldest capture first; on the same day the last row wins (an overlay's). */
function snapshots(ws: Workspace, source: string, metric: string): { end: number; value: number }[] {
  const byDay = new Map<number, number>();
  for (const m of ws.metrics) {
    if (m["source"] === source && m["metric"] === metric && typeof m["value"] === "number") byDay.set(captureDay(m), m["value"]);
  }
  return [...byDay.entries()].map(([end, value]) => ({ end, value })).sort((a, b) => a.end - b.end);
}

/** The day's share of the earliest-captured `<metric>` snapshot whose `span` days, ending on its capture day, include the day. */
function spread(ws: Workspace, source: string, metric: string, span: number, day: number): number | null {
  const w = snapshots(ws, source, metric).find((s) => day <= s.end && day > s.end - span * DAY);
  if (!w) return null;
  const parts = split(Math.round(w.value), Array.from({ length: span }, () => 1));
  return parts[Math.round((w.end - day) / DAY)] ?? null;
}

/**
 * The daily value of a metric family on a day: the `<family>_1d` snapshot captured that day
 * (the last one wins, so an overlay's `metrics+` row replaces the fixture's), else the
 * `<family>_7d`, then the `<family>_28d`, snapshot whose days end on its capture day, spread
 * evenly over them.
 */
export function dailyValue(ws: Workspace, source: string, family: string, day: number): number | null {
  const daily = snapshots(ws, source, `${family}_1d`).find((s) => s.end === day);
  if (daily) return daily.value;
  return spread(ws, source, `${family}_7d`, 7, day) ?? spread(ws, source, `${family}_28d`, 28, day);
}

/** The `<family>_28d` snapshot whose 28-day window is exactly these days, if one was captured on the last of them. */
function windowSnapshot(ws: Workspace, source: string, family: string, days: number[]): number | null {
  if (days.length !== 28) return null;
  return snapshots(ws, source, `${family}_28d`).find((s) => s.end === days.at(-1))?.value ?? null;
}

/** A family's total over a range: its 28-day snapshot when the range is that snapshot's window, else the sum of its days. */
export function rangeTotal(ws: Workspace, source: string, family: string, days: number[]): number {
  return windowSnapshot(ws, source, family, days) ?? days.reduce((a, d) => a + (dailyValue(ws, source, family, d) ?? 0), 0);
}

// ---- analytics -------------------------------------------------------------------------

type EventKind = "signups" | "sessions";

function analyticsFields(ws: Workspace): Row {
  const a = ws.integrations["analytics"] as Row | undefined;
  return (a?.["fields"] as Row | undefined) ?? {};
}

/** Which metric family an event name reads: the mapped sign-up or page-view event, or a name that says so. */
export function eventKind(ws: Workspace, event: unknown): EventKind | null {
  const e = String(event ?? "").trim();
  if (!e) return null;
  const f = analyticsFields(ws);
  const mapped = (k: string) => String(f[k] ?? "").split(/\s+/)[0] === e;
  if (mapped("signups") || /sign.?up|signed_up|registration/i.test(e)) return "signups";
  if (mapped("sessions") || /^\$?pageview$|session|page_?view|visit/i.test(e)) return "sessions";
  return null;
}

const usersFor = (kind: EventKind, events: number) => (kind === "signups" ? events : Math.round(events * 0.78));

const REFERRERS = [
  { value: "google", w: 38 },
  { value: "direct", w: 27 },
  { value: "newsletter", w: 14 },
  { value: "github.com", w: 12 },
  { value: "linkedin.com", w: 9 },
];
const UTM_ROWS = [
  { utm_source: "google", utm_medium: "organic", utm_campaign: null, utm_content: null, w: 40 },
  { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null, w: 26 },
  { utm_source: "newsletter", utm_medium: "email", utm_campaign: "november-digest", utm_content: "replay-api", w: 14 },
  { utm_source: "github", utm_medium: "referral", utm_campaign: null, utm_content: null, w: 11 },
  { utm_source: "linkedin", utm_medium: "social", utm_campaign: "replay-launch", utm_content: "post-1", w: 9 },
];

function periodKey(day: number, interval: unknown): string | null {
  const d = new Date(day);
  if (interval === "day") return isoDay(day);
  if (interval === "week") return isoDay(day - ((d.getUTCDay() + 7) % 7) * DAY);
  if (interval === "month") return `${isoDay(day).slice(0, 7)}-01`;
  return null;
}

function queryEvents(ws: Workspace, args: Row): Row {
  const days = range(args);
  if (args["interval"] !== undefined && !["day", "week", "month"].includes(String(args["interval"]))) bad("interval is one of day, week, month.");
  const kind = eventKind(ws, args["event"]);
  if (!args["event"]) bad("event is required.");
  if (!kind) return { rows: [], total_events: 0, total_users: 0 };
  const breakdown = typeof args["breakdown"] === "string" && args["breakdown"] ? args["breakdown"] : null;
  const groups = new Map<string, { period: string | null; breakdown: string | null; events: number; users: number }>();
  let totalEvents = 0;
  // Without an interval the range is one period, so a 28-day range reads its _28d snapshot.
  const whole = args["interval"] === undefined && windowSnapshot(ws, "analytics", kind, days) !== null;
  const perPeriod: [number, number | null][] = whole ? [[days[0]!, rangeTotal(ws, "analytics", kind, days)]] : days.map((d) => [d, dailyValue(ws, "analytics", kind, d)]);
  for (const [day, v] of perPeriod) {
    if (v === null) continue;
    totalEvents += v;
    const period = periodKey(day, args["interval"]);
    const parts = breakdown ? split(v, REFERRERS.map((r) => r.w)).map((n, i) => ({ b: REFERRERS[i]!.value, n })) : [{ b: null as string | null, n: v }];
    for (const { b, n } of parts) {
      const key = `${period}|${b}`;
      const g = groups.get(key) ?? { period, breakdown: b, events: 0, users: 0 };
      g.events += n;
      g.users += usersFor(kind, n);
      groups.set(key, g);
    }
  }
  const rows = [...groups.values()].filter((g) => g.events > 0).sort((x, y) => String(x.period).localeCompare(String(y.period)) || y.events - x.events);
  // Distinct users across the range are fewer than the per-period sum for page views (returning visitors).
  const totalUsers = kind === "signups" ? totalEvents : Math.round(usersFor(kind, totalEvents) * (days.length > 1 ? 0.86 : 1));
  return { rows, total_events: totalEvents, total_users: totalUsers };
}

function total(ws: Workspace, kind: EventKind, days: number[]): number {
  return rangeTotal(ws, "analytics", kind, days);
}

function funnel(ws: Workspace, args: Row): Row {
  const days = range(args);
  const steps = Array.isArray(args["steps"]) ? (args["steps"] as unknown[]).map(String) : [];
  if (steps.length < 2 || steps.length > 10) bad("steps is an ordered list of 2 to 10 event names.");
  let prev = 0;
  let first = 0;
  return {
    steps: steps.map((event, i) => {
      const kind = eventKind(ws, event);
      const known = kind ? usersFor(kind, total(ws, kind, days)) : null;
      // An event the history does not record converts from the step before at a fixed 42%.
      const users = i === 0 ? (known ?? 0) : Math.min(prev, known ?? Math.round(prev * 0.42));
      if (i === 0) first = users;
      const fromPrevious = i === 0 ? (users > 0 ? 1 : 0) : prev === 0 ? 0 : Number((users / prev).toFixed(4));
      const fromFirst = first === 0 ? 0 : Number((users / first).toFixed(4));
      prev = users;
      return { event, users, from_previous: fromPrevious, from_first: fromFirst };
    }),
  };
}

function landingPages(ws: Workspace): { page: string; w: number }[] {
  const posts = ws.content.filter((p) => p["status"] === "published" && p["slug"]).map((p, i) => ({ page: `/blog/${String(p["slug"])}`, w: 12 - i }));
  return [{ page: "/", w: 30 }, { page: "/pricing", w: 12 }, { page: "/docs/quickstart", w: 10 }, ...posts];
}

function pageResultsByUtm(ws: Workspace, args: Row): Row {
  const days = range(args);
  const sessions = total(ws, "sessions", days);
  const goals = args["goal_event"] ? (eventKind(ws, args["goal_event"]) === "signups" ? total(ws, "signups", days) : 0) : null;
  const pages = landingPages(ws);
  const cells = UTM_ROWS.flatMap((u) => pages.map((p) => ({ ...u, page: p.page, w: u.w * p.w })));
  const sessionParts = split(sessions, cells.map((c) => c.w));
  // Sign-ups land mostly on the home page, pricing and the quickstart.
  const goalParts = goals === null ? null : split(goals, cells.map((c) => c.w * (["/", "/pricing", "/docs/quickstart"].includes(c.page) ? 3 : 1)));
  const want = (k: "utm_source" | "utm_medium" | "utm_campaign" | "utm_content", v: string | null) => args[k] === undefined || args[k] === null || args[k] === v;
  const rows = cells
    .map((c, i) => ({ page: c.page, utm_source: c.utm_source, utm_medium: c.utm_medium, utm_campaign: c.utm_campaign, utm_content: c.utm_content, sessions: sessionParts[i]!, users: Math.round(sessionParts[i]! * 0.82), goal_events: goalParts ? goalParts[i]! : null }))
    .filter((r) => r.sessions > 0 && want("utm_source", r.utm_source) && want("utm_medium", r.utm_medium) && want("utm_campaign", r.utm_campaign) && want("utm_content", r.utm_content))
    .sort((x, y) => y.sessions - x.sessions)
    .slice(0, 100);
  return { rows };
}

// ---- search console --------------------------------------------------------------------

function searchSite(ws: Workspace): string {
  const sc = (ws.integrations["search_console"] ?? ws.integrations["search-console"]) as Row | undefined;
  const fields = (sc?.["fields"] as Row | undefined) ?? {};
  return String(fields["property"] ?? fields["site"] ?? "sc-domain:example.dev");
}

function siteHost(site: string): string {
  return site.startsWith("sc-domain:") ? `https://${site.slice("sc-domain:".length)}` : site.replace(/\/$/, "");
}

function searchQueries(ws: Workspace): { query: string; page: string; w: number }[] {
  const host = siteHost(searchSite(ws));
  const brand = (String(ws.context["positioningStatement"] ?? "").split(/\s+is\s+/)[0] ?? "").trim().toLowerCase();
  const fromContent = ws.content
    .filter((p) => p["status"] === "published" && typeof p["targetKeyword"] === "string")
    .map((p, i) => ({ query: String(p["targetKeyword"]), page: String(p["canonicalUrl"] ?? `${host}/blog/${String(p["slug"])}`), w: 20 - i * 2 }));
  return [...(brand && brand.length < 40 ? [{ query: brand, page: `${host}/`, w: 30 }, { query: `${brand} pricing`, page: `${host}/pricing`, w: 8 }] : []), ...fromContent];
}

function searchTotals(ws: Workspace, days: number[]): { clicks: number; impressions: number } {
  return {
    clicks: rangeTotal(ws, "search_console", "search_clicks", days),
    impressions: rangeTotal(ws, "search_console", "search_impressions", days),
  };
}

function checkSite(ws: Workspace, args: Row): void {
  if (args["site"] !== undefined && args["site"] !== searchSite(ws)) bad(`User does not have sufficient permission for site '${String(args["site"])}'. The property is ${searchSite(ws)}.`);
}

function limitOf(args: Row): number {
  const n = args["limit"] === undefined ? 100 : Number(args["limit"]);
  if (!Number.isInteger(n) || n < 1 || n > 1000) bad("limit is 1 to 1000.");
  return n;
}

/** Average position for a query: stable per query, so a position moves only when the fixture's numbers do. */
function position(query: string, i: number): number {
  return Number((i === 0 ? 1.2 : 2 + unit(query) * 9).toFixed(1));
}

/**
 * The snapshot of a point-like 28-day metric (an average) for a range: the earliest whose window holds
 * the range's last day, or, when the range ends after the latest snapshot, the latest one before it.
 */
function averageSnapshot(ws: Workspace, metric: string, days: number[]): number | null {
  const last = days.at(-1);
  if (last === undefined) return null;
  const all = snapshots(ws, "search_console", metric);
  const covering = all.find((s) => last <= s.end && last > s.end - 28 * DAY);
  if (covering) return covering.value;
  return all.filter((s) => s.end <= last).at(-1)?.value ?? null;
}

function queryRows(ws: Workspace, days: number[]) {
  const qs = searchQueries(ws);
  const t = searchTotals(ws, days);
  // The listed queries carry all of the property's clicks and impressions, so query and page
  // totals equal the search_clicks_28d and search_impressions_28d snapshots for the same days.
  const clicks = split(t.clicks, qs.map((q) => q.w));
  const impressions = split(t.impressions, qs.map((q, i) => q.w * (i === 0 ? 0.5 : 1.4)));
  const base = qs.map((q, i) => position(q.query, i));
  // With an average_position_28d snapshot over the range's last day, positions shift so their
  // impression-weighted average is that snapshot.
  const target = averageSnapshot(ws, "average_position_28d", days);
  const imp = impressions.reduce((a, b) => a + b, 0);
  const avg = imp ? base.reduce((a, p, i) => a + p * impressions[i]!, 0) / imp : 0;
  const shift = target === null || !imp ? 0 : target - avg;
  return qs
    .map((q, i) => ({ query: q.query, page: q.page, clicks: clicks[i]!, impressions: impressions[i]!, ctr: impressions[i] ? Number((clicks[i]! / impressions[i]!).toFixed(4)) : 0, position: Number(Math.max(1, base[i]! + shift).toFixed(1)) }))
    .filter((r) => r.impressions > 0);
}

function getQueries(ws: Workspace, args: Row): Row {
  checkSite(ws, args);
  const days = range(args);
  const rows = queryRows(ws, days).filter((r) => !args["page"] || r.page === args["page"]);
  return { rows: rows.slice(0, limitOf(args)).map(({ page: _p, ...r }) => r) };
}

function getPages(ws: Workspace, args: Row): Row {
  checkSite(ws, args);
  const days = range(args);
  const byPage = new Map<string, { page: string; clicks: number; impressions: number; weighted: number }>();
  for (const r of queryRows(ws, days).filter((x) => !args["query"] || x.query === args["query"])) {
    const p = byPage.get(r.page) ?? { page: r.page, clicks: 0, impressions: 0, weighted: 0 };
    p.clicks += r.clicks;
    p.impressions += r.impressions;
    p.weighted += r.position * r.impressions;
    byPage.set(r.page, p);
  }
  const rows = [...byPage.values()]
    .map((p) => ({ page: p.page, clicks: p.clicks, impressions: p.impressions, ctr: p.impressions ? Number((p.clicks / p.impressions).toFixed(4)) : 0, position: p.impressions ? Number((p.weighted / p.impressions).toFixed(1)) : 0 }))
    .sort((x, y) => y.clicks - x.clicks);
  return { rows: rows.slice(0, limitOf(args)) };
}

function getPositions(ws: Workspace, args: Row): Row {
  checkSite(ws, args);
  const days = range(args);
  if (!Array.isArray(args["queries"]) || args["queries"].length === 0) bad("queries is a list of one or more search queries.");
  const asked = new Set((args["queries"] as unknown[]).map((q) => String(q).toLowerCase()));
  return { rows: queryRows(ws, days).filter((r) => asked.has(r.query.toLowerCase())).map((r) => ({ query: r.query, page: r.page, position: r.position, clicks: r.clicks, impressions: r.impressions })) };
}

const OPERATIONS: Record<SourceKind, Record<string, (ws: Workspace, args: Row) => Row>> = {
  analytics: { query_events: queryEvents, funnel, page_results_by_utm: pageResultsByUtm },
  "search-console": { get_queries: getQueries, get_pages: getPages, get_positions: getPositions },
};

export function sourceOperations(kind: SourceKind): string[] {
  return Object.keys(OPERATIONS[kind]);
}

/** Answers one operation of a fake source from the workspace's metric history. */
export function answerSource(kind: SourceKind, op: string, args: Row, ws: Workspace): SourceAnswer {
  const fn = OPERATIONS[kind][op];
  if (!fn) return { isError: true, body: `unknown ${kind} operation ${op}` };
  try {
    return { isError: false, body: fn(ws, args) };
  } catch (err) {
    if (err instanceof InputError) return { isError: true, body: { status: 400, detail: err.message } };
    throw err;
  }
}
