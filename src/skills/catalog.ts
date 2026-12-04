// A local checkout of the Artemis catalog (skills/<name>/SKILL.md with references/, and
// adapters/<name>/SKILL.md), answered in the shape of Quiver's list_skills and get_skill.
// The offline skill source (ARTEMIS_SKILLS_DIR) and the fake Quiver both serve it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";
import { ConfigError } from "../errors.ts";
import {
  closestNames,
  PAYLOAD_BUDGET,
  parseContract,
  parseSkillFile,
  splitList,
  type GetSkillResult,
  type ListSkillsOptions,
  type ListSkillsResult,
  type RubricPayload,
  type SkillEntry,
  type SkillKind,
  type SkillResource,
} from "./contract.ts";

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const URI = /^artemis:\/\/(skills|adapters)\/([a-z0-9-]+)\/(.+)$/;
export const CONVENTIONS = "conventions";

export interface CatalogPaths {
  root: string;
  skills: string;
  adapters: string;
}

/** A catalog root holds skills/ and adapters/; a bare skills directory takes adapters/ beside it. */
export function catalogPaths(dir: string): CatalogPaths {
  const root = resolve(dir);
  if (existsSync(join(root, "skills"))) return { root, skills: join(root, "skills"), adapters: join(root, "adapters") };
  const parent = resolve(root, "..");
  return { root: parent, skills: root, adapters: join(parent, "adapters") };
}

/** What a workspace adds to the catalog: its own rubrics and its integrations config. */
export interface WorkspaceView {
  rubric(outputType: string, audience?: string): Promise<unknown>;
  integrations(): Promise<Record<string, unknown>>;
}

export const EMPTY_WORKSPACE: WorkspaceView = {
  rubric: async () => null,
  integrations: async () => ({}),
};

export interface PayloadExtras {
  audience?: string;
  runId: string | null;
  /** Tool names to look for in a skill body when its frontmatter does not list them. */
  knownTools?: readonly string[];
}

interface SkillFile {
  name: string;
  kind: SkillKind;
  dir: string;
  text: string;
  description: string;
  metadata: Record<string, unknown>;
  body: string;
}

const normCategory = (c: string): string => c.trim().toLowerCase().replace(/_/g, "-");

export class Catalog {
  readonly paths: CatalogPaths;

  constructor(dir: string) {
    this.paths = catalogPaths(dir);
    if (!existsSync(this.paths.skills)) throw new ConfigError(`no skills directory at ${this.paths.skills}`);
  }

  /** The catalog's pinned version (PINNED_VERSION in skills/ or the root), else its package version, else "local". */
  version(): string {
    for (const file of [join(this.paths.skills, "PINNED_VERSION"), join(this.paths.root, "PINNED_VERSION")]) {
      if (existsSync(file)) {
        const pinned = readFileSync(file, "utf8").trim();
        if (pinned) return pinned;
      }
    }
    try {
      const pkg = JSON.parse(readFileSync(join(this.paths.root, "package.json"), "utf8")) as { version?: unknown };
      return typeof pkg.version === "string" ? pkg.version : "local";
    } catch {
      return "local";
    }
  }

  /** Skill or adapter folders that hold a SKILL.md (conventions and _template are not skills). */
  names(kind: SkillKind): string[] {
    const dir = kind === "skill" ? this.paths.skills : this.paths.adapters;
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && NAME.test(e.name) && e.name !== CONVENTIONS && existsSync(join(dir, e.name, "SKILL.md")))
      .map((e) => e.name)
      .sort();
  }

  private read(kind: SkillKind, name: string): SkillFile {
    const dir = join(kind === "skill" ? this.paths.skills : this.paths.adapters, name);
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    const parsed = parseSkillFile(text);
    return { name, kind, dir, text, description: parsed.description, metadata: parsed.metadata, body: parsed.body };
  }

  conventions(): string {
    const file = join(this.paths.skills, CONVENTIONS, "SKILL.md");
    return existsSync(file) ? parseSkillFile(readFileSync(file, "utf8")).body : "";
  }

  async list(opts: ListSkillsOptions = {}, ws: WorkspaceView = EMPTY_WORKSPACE): Promise<ListSkillsResult> {
    const kind = opts.kind ?? "skill";
    const kinds: SkillKind[] = kind === "all" ? ["skill", "adapter"] : [kind];
    const configured = new Set(Object.keys(await ws.integrations()).map(normCategory));
    const filter = opts.filter?.trim().toLowerCase();
    const skills: SkillEntry[] = [];
    for (const k of kinds) {
      for (const name of this.names(k)) {
        const f = this.read(k, name);
        if (filter && !`${name} ${f.description}`.toLowerCase().includes(filter)) continue;
        const contract = k === "skill" ? parseContract(f.metadata) : null;
        const adapters = contract ? contract.adapters.map((a) => a.name) : [];
        skills.push({
          name,
          kind: k,
          description: f.description,
          output_type: contract ? contract.outputType : null,
          // The context sections the skill reads (artemis-reads), so doctor can warn on empty ones.
          ...(contract ? { reads: contract.reads } : {}),
          adapters,
          needs_connector: adapters.filter((a) => !configured.has(normCategory(a))),
          installed: false,
        });
      }
    }
    return { catalog_version: this.version(), skills };
  }

  private kindOf(name: string): SkillKind {
    if (NAME.test(name) && name !== CONVENTIONS) {
      if (existsSync(join(this.paths.skills, name, "SKILL.md"))) return "skill";
      if (existsSync(join(this.paths.adapters, name, "SKILL.md"))) return "adapter";
    }
    const near = closestNames(name, [...this.names("skill"), ...this.names("adapter")]);
    throw new ConfigError(`unknown skill "${name}"; closest: ${near.join(", ")}`);
  }

  async get(name: string, extras: PayloadExtras, ws: WorkspaceView = EMPTY_WORKSPACE): Promise<GetSkillResult> {
    const kind = this.kindOf(name);
    const f = this.read(kind, name);
    const conventions = this.conventions();
    const base = { name, kind, catalog_version: this.version(), conventions, skill: f.text, adapters: [] as { name: string; content: string }[], expired_run_ids: [] as string[] };
    if (kind === "adapter") {
      return { ...base, run_id: null, template: null, rubric: null, example: null, resources: this.references(f, new Set()), quiver_tools: [] };
    }
    const contract = parseContract(f.metadata);
    const refs = this.refFiles(f);
    const template = pick(refs, `${name}-template.md`, /-template\.md$/);
    const shippedRubric = pick(refs, `${name}-rubric.md`, /-rubric\.md$/);
    const example = refs.find((r) => /^example[-.]/.test(r)) ?? null;
    let rubric: RubricPayload | null = null;
    if (contract.outputType) {
      const own = await ws.rubric(contract.outputType, extras.audience);
      if (own) rubric = { source: "workspace", output_type: contract.outputType, content: own };
      else if (shippedRubric) rubric = { source: "shipped", output_type: contract.outputType, content: this.ref(f, shippedRubric) };
    }
    const adapters = await this.adaptersFor(contract.adapters.map((a) => a.name), ws);
    const used = new Set([template, shippedRubric, example].filter((x): x is string => Boolean(x)));
    const payload: GetSkillResult = {
      ...base,
      run_id: extras.runId,
      template: template ? this.ref(f, template) : null,
      rubric,
      example: example ? this.ref(f, example) : null,
      adapters,
      resources: this.references(f, used),
      quiver_tools: quiverToolsOf(f, extras.knownTools ?? []),
    };
    return payloadSize(payload) > PAYLOAD_BUDGET ? split(payload) : payload;
  }

  private refFiles(f: SkillFile): string[] {
    const dir = join(f.dir, "references");
    return existsSync(dir) ? readdirSync(dir).filter((x) => x.endsWith(".md")).sort() : [];
  }

  private ref(f: SkillFile, file: string): string {
    return readFileSync(join(f.dir, "references", file), "utf8");
  }

  /** Reference files not already in the payload, as resources to fetch on demand. */
  private references(f: SkillFile, used: Set<string>): SkillResource[] {
    return this.refFiles(f)
      .filter((r) => !used.has(r))
      .map((r) => ({ uri: `artemis://${f.kind === "skill" ? "skills" : "adapters"}/${f.name}/references/${r}`, kind: "reference" as const }));
  }

  /** The adapter for each declared category the workspace's integrations config names. */
  private async adaptersFor(categories: string[], ws: WorkspaceView): Promise<{ name: string; content: string }[]> {
    const integrations = await ws.integrations();
    const tools = new Map(Object.entries(integrations).map(([k, v]) => [normCategory(k), String((v as Record<string, unknown> | null)?.["tool"] ?? "").toLowerCase()]));
    const out: { name: string; content: string }[] = [];
    for (const category of categories.map(normCategory)) {
      const tool = tools.get(category);
      if (!tool) continue;
      const hit = this.names("adapter")
        .map((n) => this.read("adapter", n))
        .find((a) => normCategory(String(a.metadata["artemis-adapter-category"] ?? "")) === category && (String(a.metadata["artemis-adapter-tool"] ?? "").toLowerCase() === tool || a.name === `${category}-${tool}`));
      if (hit) out.push({ name: hit.name, content: hit.text });
    }
    return out;
  }

  /** Serves a resource URI from get_skill: a reference file, a split example, or a split rubric as { source, output_type, content } JSON. */
  async readResource(uri: string, ws: WorkspaceView = EMPTY_WORKSPACE): Promise<string> {
    const m = URI.exec(uri);
    if (!m) throw new ConfigError(`not an Artemis resource: ${uri}`);
    const kind: SkillKind = m[1] === "skills" ? "skill" : "adapter";
    const name = m[2]!;
    if (this.kindOf(name) !== kind) throw new ConfigError(`not an Artemis resource: ${uri}`);
    const f = this.read(kind, name);
    const rest = m[3]!;
    if (rest === "rubric" || rest === "example") return this.unsplitPart(f, rest, ws);
    const target = normalize(join(f.dir, rest));
    if (!target.startsWith(join(f.dir, "references") + sep) || !existsSync(target)) throw new ConfigError(`no resource ${uri}`);
    return readFileSync(target, "utf8");
  }

  private async unsplitPart(f: SkillFile, part: "rubric" | "example", ws: WorkspaceView): Promise<string> {
    const refs = this.refFiles(f);
    if (part === "example") {
      const ex = refs.find((r) => /^example[-.]/.test(r));
      if (!ex) throw new ConfigError(`${f.name} has no example`);
      return this.ref(f, ex);
    }
    const outputType = parseContract(f.metadata).outputType;
    const own = outputType ? await ws.rubric(outputType) : null;
    if (own) return JSON.stringify({ source: "workspace", output_type: outputType, content: own } satisfies RubricPayload);
    const shipped = pick(refs, `${f.name}-rubric.md`, /-rubric\.md$/);
    if (!shipped) throw new ConfigError(`${f.name} has no rubric`);
    return JSON.stringify({ source: "shipped", output_type: outputType, content: this.ref(f, shipped) } satisfies RubricPayload);
  }
}

function pick(files: string[], exact: string, pattern: RegExp): string | null {
  return files.includes(exact) ? exact : (files.find((f) => pattern.test(f)) ?? null);
}

/** The Quiver tools a skill calls: `artemis-quiver-tools` when declared, else every known tool name in its SKILL.md. */
function quiverToolsOf(f: SkillFile, known: readonly string[]): string[] {
  const declared = splitList(f.metadata["artemis-quiver-tools"]);
  if (declared.length > 0) return declared;
  const words = new Set(f.text.match(/[a-z][a-z0-9_]*/g) ?? []);
  return known.filter((t) => words.has(t)).sort();
}

export function rubricText(r: RubricPayload): string {
  return typeof r.content === "string" ? r.content : JSON.stringify(r.content);
}

export function payloadSize(p: GetSkillResult): number {
  return p.conventions.length + p.skill.length + (p.template?.length ?? 0) + (p.rubric ? rubricText(p.rubric).length : 0) + (p.example?.length ?? 0) + p.adapters.reduce((n, a) => n + a.content.length, 0);
}

/** An oversized payload keeps conventions, SKILL.md and the template; rubric and example become resources. */
function split(p: GetSkillResult): GetSkillResult {
  const base = `artemis://skills/${p.name}`;
  const moved: SkillResource[] = [
    ...(p.rubric ? [{ uri: `${base}/rubric`, kind: "rubric" as const }] : []),
    ...(p.example !== null ? [{ uri: `${base}/example`, kind: "example" as const }] : []),
  ];
  return { ...p, rubric: null, example: null, resources: [...moved, ...p.resources] };
}
