// `artemis eval <skill>`: runs each prompt in the skill's evals/evals.json (with
// evals/quiver-overrides.json applied) through the gateway against the fixture workspace
// served by the fake Quiver, which serves the catalog checkout through list_skills and
// get_skill, and grades every assertion with the judge tier.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ArtemisConfig } from "../config.ts";
import { Gateway, type AdapterFactory } from "../gateway/index.ts";
import { createRedactor } from "../gateway/redact.ts";
import { completeWhole } from "../gateway/whole.ts";
import { agentLoop } from "../runner/loop.ts";
import { skillSections } from "../runner/prompt.ts";
import { buildRegistry } from "../runner/tools.ts";
import { Catalog } from "../skills/catalog.ts";
import { loadSkill, QuiverSkillSource, rubricOf } from "../skills/loader.ts";
import { startTelemetry } from "../telemetry/index.ts";
import { MemorySink } from "../telemetry/logger.ts";
import { extractJson } from "../util/json.ts";
import { FakeQuiver, loadFixtureWorkspace } from "./fake-quiver.ts";

export const EvalCaseSchema = z.object({
  id: z.number().int(),
  prompt: z.string().min(1),
  expected_output: z.string().default(""),
  assertions: z.array(z.string()).default([]),
  files: z.array(z.unknown()).default([]),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const EvalsFileSchema = z.object({ skill_name: z.string(), evals: z.array(EvalCaseSchema) });

export const OverridesSchema = z.object({
  skill_name: z.string(),
  replace: z.array(z.object({ id: z.number().int(), assertion: z.string(), with: z.string() })).default([]),
  add: z.array(z.object({ id: z.number().int(), assertions: z.array(z.string()) })).default([]),
  new: z.array(EvalCaseSchema).default([]),
});
export type Overrides = z.infer<typeof OverridesSchema>;

/** Replacements first, then additions, then new evals appended. A replace that matches nothing is an error. */
export function applyOverrides(evals: EvalCase[], overrides: Overrides | null): EvalCase[] {
  const out = evals.map((e) => ({ ...e, assertions: [...e.assertions] }));
  if (!overrides) return out;
  for (const r of overrides.replace) {
    const target = out.find((e) => e.id === r.id);
    const idx = target?.assertions.indexOf(r.assertion) ?? -1;
    if (!target || idx < 0) throw new Error(`quiver-overrides: eval ${r.id} has no assertion "${r.assertion}"`);
    target.assertions[idx] = r.with;
  }
  for (const a of overrides.add) {
    const target = out.find((e) => e.id === a.id);
    if (!target) throw new Error(`quiver-overrides: add targets missing eval ${a.id}`);
    target.assertions.push(...a.assertions);
  }
  for (const n of overrides.new) {
    if (out.some((e) => e.id === n.id)) throw new Error(`quiver-overrides: new eval id ${n.id} already exists`);
    out.push({ ...n, assertions: [...n.assertions] });
  }
  return out;
}

export function loadEvalCases(skillDir: string): EvalCase[] {
  const file = join(skillDir, "evals", "evals.json");
  if (!existsSync(file)) throw new Error(`no evals/evals.json in ${skillDir}`);
  const evals = EvalsFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const ovFile = join(skillDir, "evals", "quiver-overrides.json");
  const overrides = existsSync(ovFile) ? OverridesSchema.parse(JSON.parse(readFileSync(ovFile, "utf8"))) : null;
  return applyOverrides(evals.evals, overrides);
}

export interface AssertionResult {
  assertion: string;
  pass: boolean;
  reason: string;
}

export interface CaseResult {
  id: number;
  results: AssertionResult[];
  error?: string;
}

export interface SkillEvalResult {
  skill: string;
  cases: CaseResult[];
  costUsd: number;
  passed: boolean;
}

const GradeSchema = z.object({ results: z.array(z.object({ assertion: z.string(), pass: z.boolean(), reason: z.string().default("") })) });

const EVAL_SCOPES = ["quiver.read", "quiver.saveArtifact", "quiver.saveContent", "quiver.research", "quiver.tasks", "quiver.logPerformance", "quiver.metrics", "quiver.memory"];

export interface EvalOptions {
  config: ArtemisConfig;
  fixtureDir: string;
  /** The catalog checkout (skills/ and adapters/); defaults to ARTEMIS_SKILLS_DIR. */
  catalogDir?: string;
  adapterFactory?: AdapterFactory;
  maxTurns?: number;
}

export async function evalSkill(skillName: string, opts: EvalOptions): Promise<SkillEvalResult> {
  const catalogDir = opts.catalogDir ?? process.env["ARTEMIS_SKILLS_DIR"];
  if (!catalogDir) throw new Error("artemis eval needs a catalog checkout: set ARTEMIS_SKILLS_DIR or pass catalogDir");
  const cases = loadEvalCases(join(new Catalog(catalogDir).paths.skills, skillName));
  const ws = loadFixtureWorkspace(opts.fixtureDir);
  const tel = startTelemetry({ config: opts.config, job: `eval-${skillName}`, runId: `eval-${Date.now()}`, redact: createRedactor([]), sink: new MemorySink() });
  const gateway = new Gateway({ config: opts.config, telemetry: tel, ...(opts.adapterFactory ? { adapterFactory: opts.adapterFactory } : {}) });
  const results: CaseResult[] = [];
  for (const c of cases) {
    const fake = new FakeQuiver(ws, { catalogDir });
    const quiver = await fake.connect();
    try {
      const skills = new QuiverSkillSource(quiver);
      const skill = await loadSkill(skills, skillName, { host: "runner" });
      const registry = await buildRegistry({ scopes: EVAL_SCOPES, quiver, skill, config: opts.config, skills });
      // The transcript shows the model's calls; loading the skill is the harness's own.
      const loadCalls = quiver.calls.length;
      const system = [
        "You are running an Artemis skill. The Quiver tools are connected. Answer the message by following the skill. This run is unattended: no person will answer, so follow the conventions' section 11a (Unattended runs): never stop to ask; state each assumption in one line and continue, list the assumptions under Open decisions, and still end with the decision the skill declares.",
        ...skillSections(skill, rubricOf(skill)),
      ].join("\n\n---\n\n");
      const loop = await agentLoop({ gateway, registry, system, user: c.prompt, maxTurns: opts.maxTurns ?? 20 });
      const transcript = [
        `Tool calls in order: ${quiver.calls.slice(loadCalls).join(", ") || "none"}`,
        `Quiver writes: ${JSON.stringify(fake.writes.map((w) => ({ tool: w.tool, args: w.args })), null, 1).slice(0, 8000)}`,
        `Decisions passed to finish: ${JSON.stringify(loop.finish.decisions)}`,
        `Final output:\n${loop.finish.output}`,
      ].join("\n\n");
      results.push({ id: c.id, results: await grade(gateway, c, transcript) });
    } catch (err) {
      results.push({ id: c.id, results: c.assertions.map((a) => ({ assertion: a, pass: false, reason: "run failed" })), error: err instanceof Error ? err.message : String(err) });
    } finally {
      await quiver.close();
    }
  }
  await tel.end("done");
  const passed = results.every((r) => !r.error && r.results.every((a) => a.pass));
  return { skill: skillName, cases: results, costUsd: gateway.costUsd, passed };
}

/** The grader's token limit (the gateway default); one retry doubles it. */
const GRADE_MAX_TOKENS = 8192;

async function grade(gateway: Gateway, c: EvalCase, transcript: string): Promise<AssertionResult[]> {
  if (c.assertions.length === 0) return [];
  const res = await completeWhole(gateway, {
    tier: "judge",
    purpose: "eval-grade",
    system:
      'You grade a skill run against plain-English assertions. For each assertion decide pass or fail from the transcript alone and give a one-line reason. Reply with JSON only: {"results":[{"assertion":"","pass":true,"reason":""}]}',
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: `Prompt: ${c.prompt}\n\nExpected: ${c.expected_output}\n\nAssertions:\n${c.assertions.map((a, i) => `${i + 1}. ${a}`).join("\n")}\n\nTranscript:\n${transcript}` }],
      },
    ],
    maxTokens: GRADE_MAX_TOKENS,
  }, { step: "grading step", retryMaxTokens: GRADE_MAX_TOKENS * 2 });
  const graded = GradeSchema.parse(extractJson(res.text)).results;
  return c.assertions.map((assertion, i) => {
    const g = graded.find((r) => r.assertion === assertion) ?? graded[i];
    return { assertion, pass: g?.pass ?? false, reason: g?.reason ?? "not graded" };
  });
}

export function formatEvalResult(r: SkillEvalResult): string {
  const lines = [`${r.passed ? "PASS" : "FAIL"} ${r.skill} ($${r.costUsd.toFixed(4)})`];
  for (const c of r.cases) {
    lines.push(`  eval ${c.id}${c.error ? ` error: ${c.error}` : ""}`);
    for (const a of c.results) lines.push(`    ${a.pass ? "pass" : "FAIL"} ${a.assertion}${a.pass ? "" : ` (${a.reason})`}`);
  }
  return lines.join("\n");
}
