// What a run saved to Quiver, recorded the moment each save succeeds, so a run that fails
// later (at scoring, say) still reports the drafts and decisions it left behind. It also
// holds the plain-language notes the run adds to its finding (a missing audience, say).
import { noteLine, type NoteLine, type Produced } from "./finding.ts";

/** Model tools whose result is something the run made, and the kind it is. */
const SAVE_TOOLS: Readonly<Record<string, Produced["kind"]>> = Object.freeze({
  save_artifact: "artifact",
  update_artifact: "artifact",
  save_content: "content",
  update_content: "content",
  save_research_entry: "research",
  update_research_entry: "research",
  create_task: "task",
  update_task: "task",
});

/** One saved item, with its title when Quiver returned one (for the run's notes). */
export interface SavedItem extends Produced {
  title?: string;
}

const MAX_TITLE_CHARS = 120;

function rowOf(result: unknown): Record<string, unknown> | null {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  for (const key of ["artifact", "content", "entry", "task", "research_entry"]) {
    const inner = r[key];
    if (typeof inner === "object" && inner !== null && !Array.isArray(inner) && typeof (inner as Record<string, unknown>)["id"] === "string") return inner as Record<string, unknown>;
  }
  return r;
}

export class RunLedger {
  private readonly items: SavedItem[] = [];
  private readonly noteLines: NoteLine[] = [];

  /** Adds a plain-language note to the run's finding (once per text). */
  note(text: string): void {
    const line = noteLine(text);
    if (!this.noteLines.some((n) => n.metric === line.metric)) this.noteLines.push(line);
  }

  notes(): NoteLine[] {
    return this.noteLines.map((n) => ({ ...n }));
  }

  /** Adds an item, or fills in the url or title of one already recorded with the same id. */
  add(item: SavedItem): void {
    if (!item.id && !item.url) return;
    const at = this.items.findIndex((p) => p.kind === item.kind && ((item.id && p.id === item.id) || (!item.id && item.url && p.url === item.url)));
    if (at < 0) {
      this.items.push({ ...item });
      return;
    }
    const prev = this.items[at]!;
    this.items[at] = { ...prev, ...(item.url && !prev.url ? { url: item.url } : {}), ...(item.title && !prev.title ? { title: item.title } : {}) };
  }

  addDecision(id: string): void {
    this.add({ kind: "decision", id });
  }

  /**
   * Records what a successful model tool call saved: the item itself, and the decision Quiver
   * raised for a scored save (score_route.decision_id).
   */
  recordToolResult(tool: string, result: unknown): void {
    const kind = SAVE_TOOLS[tool];
    if (!kind) return;
    const row = rowOf(result);
    if (!row) return;
    const id = typeof row["id"] === "string" ? row["id"] : undefined;
    const url = typeof row["url"] === "string" ? row["url"] : typeof row["app_url"] === "string" ? row["app_url"] : undefined;
    const title = typeof row["title"] === "string" ? row["title"].slice(0, MAX_TITLE_CHARS) : undefined;
    this.add({ kind, ...(id ? { id } : {}), ...(url ? { url } : {}), ...(title ? { title } : {}) });
    this.recordScoreDecision(result);
  }

  /** The decision Quiver raised when a save or update carried a score. */
  recordScoreDecision(result: unknown): void {
    const route = (typeof result === "object" && result !== null ? (result as Record<string, unknown>)["score_route"] : null) as Record<string, unknown> | null | undefined;
    const decisionId = route?.["decision_id"];
    if (typeof decisionId === "string" && decisionId) this.addDecision(decisionId);
  }

  /** Saved items, in the order they were saved, without titles (the finding's `produced`). */
  list(): Produced[] {
    return this.items.map(({ title: _title, ...p }) => p);
  }

  /** Saved drafts (artifacts and content), with titles, for the failure note. */
  drafts(): SavedItem[] {
    return this.items.filter((p) => p.kind === "artifact" || p.kind === "content").map((p) => ({ ...p }));
  }

  get size(): number {
    return this.items.length;
  }
}
