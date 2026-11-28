// Synthesised workspaces for evals whose prompt describes a different company than the fixture
// (most vendored marketing-skill evals: "we sell expense software to finance teams"). One
// `claude -p` call per eval decides whether the prompt describes a company or product and, when
// it does, writes a Quiver context for it in get_context's shape from the prompt alone. The
// result is cached in fixtures/synth/<skill>-<id>.json (committed) and reused while the prompt
// is unchanged. Dev tool only.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { originForSlug } from "../../src/eval/fake-quiver-links.ts";
import type { Workspace } from "../../src/eval/fake-quiver-workspace.ts";
import { extractJson } from "../../src/util/json.ts";
import { runClaude } from "./claude-cli.ts";

type Row = Record<string, unknown>;

export interface SynthRecord {
  skill: string;
  id: number;
  prompt_sha256: string;
  describes_company: boolean;
  reason: string;
  context: Row | null;
  competitors: { name: string; homepageUrl: string | null }[];
  generated_at: string;
}

const SynthSchema = z.object({
  describes_company: z.boolean(),
  reason: z.string().default(""),
  context: z.record(z.string(), z.unknown()).nullable().default(null),
  competitors: z.array(z.object({ name: z.string(), homepageUrl: z.string().nullable().default(null) })).default([]),
});

const JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    describes_company: { type: "boolean" },
    reason: { type: "string" },
    context: { type: ["object", "null"] },
    competitors: { type: "array", items: { type: "object", properties: { name: { type: "string" }, homepageUrl: { type: ["string", "null"] } }, required: ["name"] } },
  },
  required: ["describes_company", "reason", "context", "competitors"],
});

export const SYNTH_SYSTEM = [
  "You prepare test fixtures for an eval of a marketing assistant. You get one message a person sent the assistant.",
  "Decide whether the message describes the person's own company or product (what it is, who it is for, or what it does), for example 'we sell expense management software to finance teams' or 'our Shopify inventory app'.",
  "A message that only names a task ('write a cold email', 'review this copy'), or describes a third party the person does not sell, does not describe their company: return describes_company false, context null and no competitors.",
  "When it does, write the company's product marketing context as Quiver's get_context returns it, using ONLY what the message states or directly implies. Never invent customers, customer names, quotes, numbers, prices, proof points, features or integrations. A figure the person states goes in proofPoints with evidence 'stated by the person in the request; not yet verified'. Leave a field as an empty string, empty list or null when the message does not support it.",
  "If the message does not name the company, use a plain descriptive placeholder name such as 'the company' rather than inventing a brand.",
  "Context fields and shapes:",
  "positioningStatement (string), productCategory (string), businessModel (string), coreProblem (string),",
  "icpDefinition ({ definition, decisionMaker, primaryUseCase, jobsToBeDone: string[] }),",
  "messagingPillars ([{ pillar }]), keyDifferentiators (string), competitiveLandscape ([{ name, notes }]), whyAlternativesFallShort (string),",
  "customerLanguage ({ verbatims: [{ quote, source }] }; quotes only when the message quotes a customer),",
  "proofPoints ([{ claim, evidence, whereUsable: string[] }]), activeHypotheses ([{ hypothesis, status: 'untested', evidence }]),",
  "brandVoice (string; only when the message says how to sound), wordsToUse (string[]), wordsToAvoid (string[]),",
  "audiences ([{ slug (lowercase-hyphenated), name, whoTheyAre, measuredOn, fears, words (comma-separated text) }]; one per audience the message names),",
  "objections ([{ objection, antiPersona, answer }]), switchingDynamics ({ leaving, switchCost, trigger }), learnings ({ entries: [], changelog: [] }), aiVisibility (null).",
  "competitors: only companies the message names as competitors or alternatives, with homepageUrl null unless the message gives one.",
  "Reply with JSON only.",
].join(" ");

export function promptSha(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

export function synthPath(cacheDir: string, skill: string, id: number): string {
  return join(cacheDir, `${skill}-${id}.json`);
}

export function readSynth(cacheDir: string, skill: string, id: number, prompt: string): SynthRecord | null {
  const file = synthPath(cacheDir, skill, id);
  if (!existsSync(file)) return null;
  const rec = JSON.parse(readFileSync(file, "utf8")) as SynthRecord;
  return rec.prompt_sha256 === promptSha(prompt) ? rec : null;
}

export interface SynthOptions {
  cacheDir: string;
  cwd: string;
  timeoutMs: number;
  model?: string;
}

/** The cached record for this prompt, or a new one from one `claude -p` call (then cached). */
export async function synthFor(skill: string, id: number, prompt: string, opts: SynthOptions): Promise<SynthRecord> {
  const cached = readSynth(opts.cacheDir, skill, id, prompt);
  if (cached) return cached;
  const args = [
    "-p",
    "--tools", "",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--settings", JSON.stringify({ disableAllHooks: true }),
    "--no-session-persistence",
    "--output-format", "json",
    "--max-turns", "3",
    "--system-prompt", SYNTH_SYSTEM,
    "--json-schema", JSON_SCHEMA,
    ...(opts.model ? ["--model", opts.model] : []),
  ];
  const run = await runClaude({ args, cwd: opts.cwd, stdin: `The person's message:\n\n${prompt}`, timeoutMs: opts.timeoutMs });
  if (run.timedOut) throw new Error(`synth ${skill} ${id} timed out`);
  if (run.code !== 0) throw new Error(`synth ${skill} ${id} exited ${run.code}: ${(run.stderr || run.stdout).slice(0, 400)}`);
  const out = JSON.parse(run.stdout) as Row;
  const parsed = SynthSchema.parse(out["structured_output"] ?? extractJson(String(out["result"] ?? "")));
  const rec: SynthRecord = {
    skill,
    id,
    prompt_sha256: promptSha(prompt),
    describes_company: parsed.describes_company,
    reason: parsed.reason,
    context: parsed.describes_company ? parsed.context : null,
    competitors: parsed.describes_company ? parsed.competitors : [],
    generated_at: new Date().toISOString(),
  };
  mkdirSync(opts.cacheDir, { recursive: true });
  writeFileSync(synthPath(opts.cacheDir, skill, id), `${JSON.stringify(rec, null, 2)}\n`);
  return rec;
}

const PLACEHOLDER_NAMES = /^(the )?(company|product|team|business)$/i;

/** The synthesised company's workspace slug: its name as a slug, or "synth" when the prompt names none. */
export function synthSlug(context: Row | null): string {
  const name = [context?.["companyName"], context?.["name"], context?.["productName"]].find((v): v is string => typeof v === "string" && v.trim() !== "" && !PLACEHOLDER_NAMES.test(v.trim()));
  const slug = (name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug || "synth";
}

/**
 * The workspace for a synthesised company: its context, the competitors the prompt names, the
 * workspace's rubrics and integrations, and nothing of the fixture company's research, content,
 * campaigns, memory, decisions or history.
 */
export function synthWorkspace(base: Workspace, rec: SynthRecord, now = new Date().toISOString()): Workspace {
  const context = {
    id: "ctx_synth_v1",
    orgId: "org_synth",
    version: 1,
    isActive: true,
    ...(rec.context ?? {}),
    updatedBy: "user_tessa",
    updateSource: "onboarding",
    changeSummary: "Onboarding from the team's own description.",
    createdAt: now,
  };
  return {
    ...base,
    context,
    contextHistory: [{ id: "ctx_synth_v1", version: 1, changeSummary: context.changeSummary, updateSource: "onboarding", updatedBy: "user_tessa", createdAt: now }],
    research: [],
    competitors: rec.competitors.map((c, i) => ({ id: `c_synth_${i + 1}`, name: c.name, homepageUrl: c.homepageUrl, isActive: true, watchedPages: [], lastScanAt: null, watchList: [], latest: null })),
    artifacts: [],
    campaigns: base.campaigns.filter((c) => c["name"] === "Unassigned"),
    content: [],
    tasks: [],
    memories: [],
    decisions: [],
    runs: [],
    jobs: [],
    metrics: [],
    visibilityRuns: [],
    aeoAudits: [],
    performanceLogs: [],
    sessions: [],
    integrations: {},
    settings: { ...base.settings, appOrigin: originForSlug(synthSlug(rec.context)) },
  };
}
