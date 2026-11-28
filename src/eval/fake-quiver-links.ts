// App links on fake Quiver results, the way Quiver Hosted adds them (lib/mcp/app-links.ts):
// every artifact, content piece, research entry, task, campaign and decision a tool returns
// carries `url`, an absolute link to its page on the workspace's host, and decisions also carry
// `artifact_url` and `content_url`. Routes match the app's pages: /artifacts/<id>,
// /content/<id>, /research/<id>, /campaigns/<id>, /tasks?task=<id>, and the Decisions board for
// a decision.
import type { Row, ToolSpec } from "./fake-quiver-types.ts";

export const DEFAULT_APP_ORIGIN = "https://relaywire.quivergtm.dev";

export type AppEntity = "artifact" | "content" | "research" | "task" | "campaign" | "decision";

const ROUTES: Record<AppEntity, (id: string) => string> = {
  artifact: (id) => `/artifacts/${id}`,
  content: (id) => `/content/${id}`,
  research: (id) => `/research/${id}`,
  campaign: (id) => `/campaigns/${id}`,
  task: (id) => `/tasks?task=${id}`,
  decision: () => "/decisions",
};

/** The item's app link, or undefined without an id (JSON drops the field, as Quiver Hosted's does). */
export function appUrl(origin: string, entity: AppEntity, id: unknown): string | undefined {
  if (typeof id !== "string" || id === "") return undefined;
  return `${origin}${ROUTES[entity](encodeURIComponent(id))}`;
}

/** The workspace origin for a company name: `https://<slug>.quivergtm.dev`. */
export function originForSlug(slug: string): string {
  return `https://${slug}.quivergtm.dev`;
}

const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);

/** `item` with `url` added after its id, when it has an id. */
function withUrl(origin: string, entity: AppEntity, item: unknown, idKey = "id"): unknown {
  if (!isRow(item)) return item;
  const url = appUrl(origin, entity, item[idKey]);
  return url ? { ...item, url } : item;
}

type Linker = (origin: string, out: unknown) => unknown;

const one = (entity: AppEntity, idKey = "id"): Linker => (origin, out) => (Array.isArray(out) ? out.map((x) => withUrl(origin, entity, x, idKey)) : withUrl(origin, entity, out, idKey));

const calendar: Linker = (origin, out) => {
  if (!isRow(out)) return out;
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => withUrl(origin, "content", x)) : v);
  return { ...out, scheduled: list(out["scheduled"]), unscheduled: list(out["unscheduled"]) };
};

const closeTheLoop: Linker = (origin, out) =>
  Array.isArray(out) ? out.map((r) => (isRow(r) ? { ...r, artifact_url: appUrl(origin, "artifact", r["artifact_id"]) } : r)) : out;

/** Tool name → how its result gains links, per Quiver Hosted's mcp/tools/*.ts. */
const LINKERS: Record<string, Linker> = {
  list_artifacts: one("artifact"),
  get_artifact: one("artifact"),
  save_artifact: one("artifact"),
  update_artifact: one("artifact"),
  update_artifact_status: one("artifact"),
  list_content: one("content"),
  get_content: one("content"),
  save_content: one("content"),
  update_content: one("content"),
  get_content_calendar: calendar,
  list_research_entries: one("research"),
  get_research_entry: one("research"),
  save_research_entry: one("research", "entry_id"),
  update_research_entry: one("research"),
  list_campaigns: one("campaign"),
  get_campaign: one("campaign"),
  create_campaign: one("campaign"),
  update_campaign: one("campaign"),
  update_campaign_status: one("campaign"),
  list_tasks: one("task"),
  create_task: one("task"),
  update_task: one("task"),
  submit_task_for_review: one("task"),
  get_close_the_loop_queue: closeTheLoop,
};

/** The tools with each linked tool's handler wrapped to add app links to its result. */
export function withAppLinks(tools: Record<string, ToolSpec>, origin: () => string): Record<string, ToolSpec> {
  return Object.fromEntries(
    Object.entries(tools).map(([name, spec]) => {
      const link = LINKERS[name];
      if (!link) return [name, spec];
      const handler = (args: Record<string, unknown>): unknown => {
        const out = spec.handler(args);
        return out instanceof Promise ? out.then((o: unknown) => link(origin(), o)) : link(origin(), out);
      };
      return [name, { ...spec, handler }];
    }),
  );
}
