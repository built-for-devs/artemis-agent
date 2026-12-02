// Rubric shape shared by the catalog's shipped rubric files and Quiver's rubric artifact type.
import matter from "gray-matter";

export interface RubricDimension {
  name: string;
  scored: string;
  guide: string;
  mapsTo: string;
}

export interface Rubric {
  outputType: string;
  audience: string;
  shipped: boolean;
  high: number;
  low: number;
  dimensions: RubricDimension[];
  sureYes: string[];
  sureNo: string[];
  shapePrompt: string;
  /** Max points: five per dimension. */
  max: number;
}

/** Parses a rubric markdown file in the catalog's format (frontmatter plus ## sections). */
export function parseRubricMarkdown(text: string): Rubric {
  const parsed = matter(text);
  const fm = parsed.data as Record<string, unknown>;
  const sections = splitSections(parsed.content, "## ");
  const dimensions = [...splitSections(sections.get("dimensions") ?? "", "### ").entries()].map(([heading, body]) => ({
      name: heading.replace(/^\d+\.\s*/, "").trim(),
      scored: field(body, "What's scored"),
      guide: (/\*\*Score guide:\*\*([\s\S]*?)(\*\*Maps to|$)/.exec(body)?.[1] ?? "").trim(),
      mapsTo: field(body, "Maps to"),
    }));
  return finish({
    outputType: String(fm["output_type"] ?? ""),
    audience: String(fm["audience"] ?? "any"),
    shipped: fm["shipped"] === true || fm["shipped"] === "true",
    high: Number(fm["high"] ?? 8),
    low: Number(fm["low"] ?? 5),
    dimensions,
    sureYes: bullets(sections.get("sure yes") ?? ""),
    sureNo: bullets(sections.get("sure no") ?? ""),
    shapePrompt: (sections.get("shape") ?? "").trim(),
  });
}

/** Normalises a rubric returned by Quiver's get_rubric (fields named as in spec Part 1). */
export function rubricFromQuiver(raw: unknown): Rubric | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = ("rubric" in raw ? (raw as { rubric: unknown }).rubric : raw) as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return null;
  if (typeof r["content"] === "string" && !Array.isArray(r["dimensions"])) return parseRubricMarkdown(r["content"]);
  if (!Array.isArray(r["dimensions"])) return null;
  const dims = (r["dimensions"] as Record<string, unknown>[]).map((d) => ({
    name: String(d["name"] ?? ""),
    scored: String(d["scored"] ?? d["what"] ?? d["what_scored"] ?? ""),
    guide: typeof d["score_guide"] === "string" ? d["score_guide"] : JSON.stringify(d["score_guide"] ?? d["guide"] ?? ""),
    mapsTo: String(d["maps_to"] ?? ""),
  }));
  return finish({
    outputType: String(r["output_type"] ?? ""),
    audience: String(r["audience"] ?? "any"),
    shipped: r["shipped"] === true,
    high: Number(r["high"] ?? 8),
    low: Number(r["low"] ?? 5),
    dimensions: dims,
    sureYes: Array.isArray(r["sure_yes"]) ? (r["sure_yes"] as unknown[]).map(String) : [],
    sureNo: Array.isArray(r["sure_no"]) ? (r["sure_no"] as unknown[]).map(String) : [],
    shapePrompt: String(r["shape_prompt"] ?? ""),
  });
}

/** Renders a rubric back to text for prompts. */
export function rubricToText(r: Rubric): string {
  const dims = r.dimensions
    .map((d, i) => `${i + 1}. ${d.name}: ${d.scored}\n   Score guide: ${d.guide.replace(/\n+/g, " ")}\n   Maps to: ${d.mapsTo}`)
    .join("\n");
  return [
    `Rubric: ${r.outputType} (audience ${r.audience}); each dimension 0 to 5, max ${r.max}; high ${r.high}, low ${r.low} on a 10-point scale.`,
    dims,
    `Sure yes:\n${r.sureYes.map((l) => `- ${l}`).join("\n")}`,
    `Sure no (any one is an automatic low):\n${r.sureNo.map((l) => `- ${l}`).join("\n")}`,
    `Shape: ${r.shapePrompt}`,
  ].join("\n\n");
}

function finish(r: Omit<Rubric, "max">): Rubric {
  return { ...r, max: r.dimensions.length * 5 };
}

function splitSections(text: string, marker: string): Map<string, string> {
  const out = new Map<string, string>();
  let key: string | undefined;
  let buf: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith(marker)) {
      if (key !== undefined) out.set(key, buf.join("\n"));
      key = marker === "## " ? line.slice(marker.length).trim().toLowerCase() : line.slice(marker.length).trim();
      buf = [];
    } else if (key !== undefined) {
      buf.push(line);
    }
  }
  if (key !== undefined) out.set(key, buf.join("\n"));
  return out;
}

function field(body: string, label: string): string {
  const re = new RegExp(`\\*\\*${label.replace(/'/g, "['’]")}:\\*\\*\\s*(.+)`);
  return (re.exec(body)?.[1] ?? "").trim();
}

function bullets(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim());
}
