// Loads Artemis skills over Quiver's MCP (list_skills, get_skill, resources), or from a
// local catalog checkout named by ARTEMIS_SKILLS_DIR (offline and air-gapped use). Either
// way the runner gets one shape: conventions, SKILL.md, template, rubric, example, the
// workspace's adapters, the Quiver tools the skill calls, and the run get_skill opened.
import { errorMessage, QuiverToolError, SkillLoadError, SkillsUnavailableError } from "../errors.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { CODE_ONLY_TOOLS, QUIVER_SCOPES, READ_TOOLS } from "../quiver/tools.ts";
import { parseRubricMarkdown, rubricFromQuiver, type Rubric } from "../scoring/rubric.ts";
import { Catalog, type WorkspaceView } from "./catalog.ts";
import {
  GetSkillSchema,
  ListSkillsSchema,
  RubricPayloadSchema,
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
  /** The run get_skill opened; null when it opened none (adapters, a local catalog, a refusal). */
  runId: string | null;
  /** Why Quiver refused the runner run (paused, locked, already_ran_today); null when not refused. */
  refused: string | null;
  /** Runs whose lock had expired when this one opened. */
  expiredRunIds: string[];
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
    const raw = await this.skillTool("list_skills", { ...(opts.kind ? { kind: opts.kind } : {}), ...(opts.filter ? { filter: opts.filter } : {}) });
    return ListSkillsSchema.parse(raw);
  }

  /** Calls a skill tool; a Quiver that does not list it or does not know it raises SkillsUnavailableError. */
  private async skillTool(tool: "list_skills" | "get_skill", args: Record<string, unknown>): Promise<unknown> {
    if (!(await this.quiver.serverToolNames()).includes(tool)) throw new SkillsUnavailableError();
    try {
      return await this.quiver.call(tool, args);
    } catch (err) {
      if (err instanceof QuiverToolError && UNKNOWN_TOOL.test(err.message)) throw new SkillsUnavailableError({ cause: err });
      throw err;
    }
  }

  async getSkill(name: string, opts: GetSkillOptions = {}): Promise<GetSkillResult> {
    const raw = await this.skillTool("get_skill", {
      name,
      ...(opts.audience ? { audience: opts.audience } : {}),
      ...(opts.host ? { host: opts.host } : {}),
      ...(opts.job ? { job: opts.job } : {}),
      ...(opts.timeoutSec !== undefined ? { timeout_sec: opts.timeoutSec } : {}),
      ...(opts.schedule ? { schedule: opts.schedule } : {}),
      ...(opts.force !== undefined ? { force: opts.force } : {}),
    });
    const parsed = GetSkillSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    // The run may be open even though the payload is unusable: hand its id back to be closed.
    const runId = raw && typeof raw === "object" && typeof (raw as Record<string, unknown>)["run_id"] === "string" ? ((raw as Record<string, unknown>)["run_id"] as string) : null;
    throw new SkillLoadError(`get_skill returned an unusable payload: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, runId);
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

const UNKNOWN_TOOL = /unknown tool|tool .{0,40}not found|method not found/i;

/**
 * Loads a skill with get_skill and assembles it. A payload split for size has its rubric and
 * example fetched from their resources here; references stay listed for the model to read.
 * A refused runner run still returns the skill, with runId null and the reason in refused.
 * Any failure after get_skill answered is a SkillLoadError carrying the run it opened.
 */
export async function loadSkill(source: SkillSource, name: string, opts: GetSkillOptions = {}): Promise<Skill> {
  const res: GetSkillResult = await source.getSkill(name, opts);
  try {
    return await assemble(source, res);
  } catch (err) {
    throw err instanceof SkillLoadError ? err : new SkillLoadError(errorMessage(err), res.run_id, { cause: err });
  }
}

async function assemble(source: SkillSource, res: GetSkillResult): Promise<Skill> {
  const file = parseSkillFile(res.skill);
  const contract = parseContract(file.metadata);
  let rubric = res.rubric;
  let example = res.example;
  const references: SkillResource[] = [];
  for (const r of res.resources) {
    if (r.kind === "rubric" && !rubric) rubric = RubricPayloadSchema.parse(JSON.parse(await source.readResource(r.uri)));
    else if (r.kind === "example" && example === null) example = await source.readResource(r.uri);
    else if (r.kind === "reference") references.push(r);
  }
  return {
    name: res.name,
    kind: res.kind,
    catalogVersion: res.catalog_version,
    runId: res.run_id,
    refused: res.refused?.reason ?? null,
    expiredRunIds: res.expired_run_ids,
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
