// Loads Artemis skills over Quiver's MCP (list_skills, get_skill, resources), or from a
// local catalog checkout named by ARTEMIS_SKILLS_DIR (offline and air-gapped use). Either
// way the runner gets one shape: conventions, SKILL.md, template, rubric, example, the
// workspace's adapters, the Quiver tools the skill calls, and the run get_skill opened.
import { QuiverToolError, RunRefusedError } from "../errors.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { CODE_ONLY_TOOLS, QUIVER_SCOPES, READ_TOOLS } from "../quiver/tools.ts";
import { parseRubricMarkdown, rubricFromQuiver, type Rubric } from "../scoring/rubric.ts";
import { Catalog, type WorkspaceView } from "./catalog.ts";
import {
  GetSkillSchema,
  ListSkillsSchema,
  parseContract,
  parseSkillFile,
  type GetSkillOptions,
  type GetSkillResult,
  type ListSkillsOptions,
  type ListSkillsResult,
  type RubricPayload,
  type SkillContract,
  type SkillKind,
  type SkillResource,
} from "./contract.ts";

export { parseContract, splitList, type AdapterNeed, type DecisionKind, type SkillContract } from "./contract.ts";

/** Where skills come from: Quiver's MCP, or a local catalog checkout. */
export interface SkillSource {
  readonly origin: "quiver" | "local";
  listSkills(opts?: ListSkillsOptions): Promise<ListSkillsResult>;
  getSkill(name: string, opts?: GetSkillOptions): Promise<GetSkillResult>;
  readResource(uri: string): Promise<string>;
}

export interface Skill {
  name: string;
  kind: SkillKind;
  catalogVersion: string;
  /** The run get_skill opened; null when the source opens none (adapters, a local catalog). */
  runId: string | null;
  description: string;
  contract: SkillContract;
  body: string;
  conventions: string;
  template: string | null;
  rubric: RubricPayload | null;
  example: string | null;
  adapters: { name: string; content: string }[];
  /** Resources left to fetch on demand (references the method cites). */
  references: SkillResource[];
  /** The Quiver tools the skill calls, from its metadata. */
  quiverTools: string[];
}

/** Skill tools over Quiver's MCP, exactly per the contract. */
export class QuiverSkillSource implements SkillSource {
  readonly origin = "quiver" as const;
  private readonly quiver: QuiverClient;

  constructor(quiver: QuiverClient) {
    this.quiver = quiver;
  }

  async listSkills(opts: ListSkillsOptions = {}): Promise<ListSkillsResult> {
    const raw = await this.quiver.call("list_skills", { ...(opts.kind ? { kind: opts.kind } : {}), ...(opts.filter ? { filter: opts.filter } : {}) });
    return ListSkillsSchema.parse(raw);
  }

  async getSkill(name: string, opts: GetSkillOptions = {}): Promise<GetSkillResult> {
    const raw = await this.quiver.call("get_skill", { name, ...(opts.audience ? { audience: opts.audience } : {}), ...(opts.host ? { host: opts.host } : {}) });
    return GetSkillSchema.parse(raw);
  }

  readResource(uri: string): Promise<string> {
    return this.quiver.readResource(uri);
  }
}

/** Every Quiver tool name the agent knows, for reading tool citations out of a local SKILL.md. */
export const KNOWN_QUIVER_TOOLS: readonly string[] = Object.freeze([...new Set([...READ_TOOLS, ...Object.values(QUIVER_SCOPES).flat(), ...CODE_ONLY_TOOLS])].sort());

/** The workspace half of get_skill, read through Quiver's own tools when skills come from disk. */
export function workspaceViewOf(quiver: QuiverClient): WorkspaceView {
  return {
    async rubric(outputType, audience) {
      const raw = await quiver.getRubric(outputType, audience);
      return rubricFromQuiver(raw) ? raw : null;
    },
    async integrations() {
      const raw = await quiver.call("get_integrations").catch((err: unknown) => {
        if (["AuthError", "QuiverUnreachableError"].includes((err as Error).name)) throw err;
        return {};
      });
      return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    },
  };
}

/** A local catalog checkout in the same shape. It opens no runs, so the runner calls run_started. */
export class LocalSkillSource implements SkillSource {
  readonly origin = "local" as const;
  readonly catalog: Catalog;
  private readonly ws: WorkspaceView | undefined;

  constructor(dir: string, ws?: WorkspaceView) {
    this.catalog = new Catalog(dir);
    this.ws = ws;
  }

  listSkills(opts: ListSkillsOptions = {}): Promise<ListSkillsResult> {
    return this.catalog.list(opts, this.ws);
  }

  getSkill(name: string, opts: GetSkillOptions = {}): Promise<GetSkillResult> {
    return this.catalog.get(name, { runId: null, knownTools: KNOWN_QUIVER_TOOLS, ...(opts.audience ? { audience: opts.audience } : {}) }, this.ws);
  }

  readResource(uri: string): Promise<string> {
    return this.catalog.readResource(uri, this.ws);
  }
}

/** ARTEMIS_SKILLS_DIR, when set, reads a local catalog; otherwise skills come from Quiver. */
export function skillSourceFor(quiver: QuiverClient, env: NodeJS.ProcessEnv = process.env): SkillSource {
  const dir = env["ARTEMIS_SKILLS_DIR"];
  return dir ? new LocalSkillSource(dir, workspaceViewOf(quiver)) : new QuiverSkillSource(quiver);
}

const REFUSAL = /refus|already[ _]ran|locked|paused/i;

/**
 * Loads a skill with get_skill and assembles it. A payload split for size has its rubric and
 * example fetched from their resources here; references stay listed for the model to read.
 * A refusal to open the run (paused, locked, already ran today) is a RunRefusedError.
 */
export async function loadSkill(source: SkillSource, name: string, opts: GetSkillOptions = {}): Promise<Skill> {
  let res: GetSkillResult;
  try {
    res = await source.getSkill(name, opts);
  } catch (err) {
    if (err instanceof QuiverToolError && REFUSAL.test(err.message)) throw new RunRefusedError(err.message.replace(/^get_skill:\s*(refused:\s*)?/i, ""), { cause: err });
    throw err;
  }
  const file = parseSkillFile(res.skill);
  const contract = parseContract(file.metadata);
  let rubric = res.rubric;
  let example = res.example;
  const references: SkillResource[] = [];
  for (const r of res.resources) {
    if (r.kind === "rubric" && !rubric) rubric = rubricFromResource(await source.readResource(r.uri), contract.outputType);
    else if (r.kind === "example" && example === null) example = await source.readResource(r.uri);
    else if (r.kind === "reference") references.push(r);
  }
  return {
    name: res.name,
    kind: res.kind,
    catalogVersion: res.catalog_version,
    runId: res.run_id,
    description: file.description,
    contract: rubric?.output_type && !contract.outputType ? { ...contract, outputType: rubric.output_type } : contract,
    body: file.body,
    conventions: res.conventions,
    template: res.template,
    rubric,
    example,
    adapters: res.adapters.map((a) => ({ name: a.name, content: a.content })),
    references,
    quiverTools: res.quiver_tools,
  };
}

/**
 * A rubric fetched from a resource carries no source. Quiver stores a workspace rubric as JSON
 * and ships rubrics as markdown, so JSON is read as the workspace's and markdown as shipped.
 */
function rubricFromResource(text: string, outputType: string | null): RubricPayload {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") return { source: "workspace", output_type: outputType, content: parsed };
  } catch {
    // markdown
  }
  return { source: "shipped", output_type: outputType, content: text };
}

/** The scoring rubric a skill carries: the workspace's when Quiver has one, else the shipped one. */
export function rubricOf(skill: Pick<Skill, "rubric">): Rubric | null {
  const r = skill.rubric;
  if (!r) return null;
  let rubric: Rubric | null;
  if (typeof r.content === "string") {
    let json: unknown = null;
    try {
      json = JSON.parse(r.content);
    } catch {
      json = null;
    }
    rubric = json && typeof json === "object" ? rubricFromQuiver(json) : parseRubricMarkdown(r.content);
  } else {
    rubric = rubricFromQuiver(r.content);
  }
  if (!rubric || rubric.dimensions.length === 0) return null;
  return { ...rubric, outputType: rubric.outputType || (r.output_type ?? ""), shipped: rubric.shipped || r.source === "shipped" };
}
