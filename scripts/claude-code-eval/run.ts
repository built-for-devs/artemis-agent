// Dev eval harness: runs Artemis plugin skill evals through the developer's logged-in Claude
// Code CLI (`claude -p`) against the fake Quiver over stdio, then grades each assertion with a
// second `claude -p` call. Not part of the agent runtime; nothing in src/ imports this.
//
//   node scripts/claude-code-eval/run.ts <skill>
//   node scripts/claude-code-eval/run.ts --skills brief,decisions
//   node scripts/claude-code-eval/run.ts --all
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadFixtureWorkspace, loadShippedRubrics, type Workspace } from "../../src/eval/fake-quiver-workspace.ts";
import { loadEvalCases, type EvalCase } from "../../src/eval/index.ts";
import { parseStream, runClaude } from "./claude-cli.ts";
import { brandNames, buildEvalWorkspace, loadOverlay, skillAdapters, stripFixtureNote, wantsSource, wantsTreg } from "./eval-workspace.ts";
import type { SourceKind } from "./fake-sources.ts";
import { gradeRun, type AssertionResult, type QuiverCall } from "./grade.ts";
import { readSynth, synthFor, type SynthRecord } from "./synth.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const RESULTS_DIR = join(HERE, "results");
const STDIO_SERVER = join(HERE, "fake-quiver-stdio.ts");
const TREG_SERVER = join(HERE, "fake-treg-stdio.ts");
const SOURCE_SERVER = join(HERE, "fake-source-stdio.ts");
const SOURCE_KINDS: SourceKind[] = ["analytics", "search-console"];
const SYNTH_DIR = join(REPO_ROOT, "fixtures", "synth");

interface Options {
  skills: string[];
  pluginDir: string;
  fixtureDir: string;
  concurrency: number;
  maxTurns: number;
  runTimeoutMs: number;
  gradeTimeoutMs: number;
  model?: string;
  graderModel?: string;
  evalIds: Set<number> | null;
  hooks: boolean;
  /** off: never synthesise; cache: use cached synth only; auto: synthesise when missing. */
  synth: "off" | "cache" | "auto";
  synthOnly: boolean;
}

interface Prepared {
  workspace: Workspace;
  prompt: string;
  treg: boolean;
  sources: SourceKind[];
  overlay: boolean;
  synth: SynthRecord | null;
}

interface EvalRecord {
  skill: string;
  id: number;
  prompt: string;
  status: "graded" | "error";
  fixture: { overlay: boolean; synth: boolean; treg: boolean; sources?: SourceKind[] };
  error?: string;
  runSubtype?: string;
  numTurns?: number;
  costUsd?: number;
  durationMs: number;
  finalText: string;
  quiverCalls: QuiverCall[];
  otherToolUses: { name: string; input: string }[];
  results: AssertionResult[];
}

function usage(msg?: string): never {
  if (msg) process.stderr.write(`${msg}\n\n`);
  process.stderr.write(
    "usage: node scripts/claude-code-eval/run.ts (<skill> | --skills a,b,c | --all)\n" +
      "  [--plugin-dir <path>] [--fixture-dir <path>] [--concurrency 4] [--max-turns 30]\n" +
      "  [--evals 1,2] [--model <m>] [--grader-model <m>] [--run-timeout-min 20] [--with-hooks]\n" +
      "  [--synth auto|cache|off] [--synth-only]\n",
  );
  process.exit(2);
}

function intOpt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) usage(`--${name} must be a positive integer`);
  return n;
}

function skillsWithEvals(pluginDir: string): string[] {
  const dir = join(pluginDir, "skills");
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "evals", "evals.json")))
    .sort();
}

function parseOptions(argv: string[]): Options {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      all: { type: "boolean", default: false },
      skills: { type: "string" },
      "plugin-dir": { type: "string" },
      "fixture-dir": { type: "string" },
      concurrency: { type: "string" },
      "max-turns": { type: "string" },
      evals: { type: "string" },
      model: { type: "string" },
      "grader-model": { type: "string" },
      "run-timeout-min": { type: "string" },
      "with-hooks": { type: "boolean", default: false },
      synth: { type: "string", default: "auto" },
      "synth-only": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) usage();
  const pluginDir = resolve(values["plugin-dir"] ?? process.env["ARTEMIS_PLUGIN_DIR"] ?? join(REPO_ROOT, "..", "artemis"));
  if (!existsSync(join(pluginDir, ".claude-plugin", "plugin.json"))) usage(`no plugin at ${pluginDir} (set --plugin-dir or ARTEMIS_PLUGIN_DIR)`);
  const fixtureDir = resolve(values["fixture-dir"] ?? join(REPO_ROOT, "fixtures", "workspace"));
  if (!existsSync(fixtureDir)) usage(`no fixture workspace at ${fixtureDir}`);
  const picked = [values.all, Boolean(values.skills), positionals.length > 0].filter(Boolean).length;
  if (picked !== 1) usage("give exactly one of <skill>, --skills or --all");
  const skills = values.all ? skillsWithEvals(pluginDir) : values.skills ? values.skills.split(",").map((s) => s.trim()).filter(Boolean) : positionals;
  for (const s of skills) if (!existsSync(join(pluginDir, "skills", s, "evals", "evals.json"))) usage(`skill ${s} has no evals/evals.json`);
  const synth = values.synth as Options["synth"];
  if (!["off", "cache", "auto"].includes(synth)) usage("--synth must be auto, cache or off");
  const evalIds = values.evals ? new Set(values.evals.split(",").map((x) => intOpt(x.trim(), 0, "evals"))) : null;
  return {
    skills,
    pluginDir,
    fixtureDir,
    concurrency: intOpt(values.concurrency, 4, "concurrency"),
    maxTurns: intOpt(values["max-turns"], 30, "max-turns"),
    runTimeoutMs: intOpt(values["run-timeout-min"], 20, "run-timeout-min") * 60_000,
    gradeTimeoutMs: 5 * 60_000,
    ...(values.model ? { model: values.model } : {}),
    ...(values["grader-model"] ? { graderModel: values["grader-model"] } : {}),
    evalIds,
    hooks: values["with-hooks"],
    synth,
    synthOnly: values["synth-only"],
  };
}

const SOURCE_LINES: Record<SourceKind, string> = {
  analytics: "Analytics is connected as the `analytics` MCP server: it stands in for the workspace's analytics adapter and its field mapping, so call its query_events, funnel and page_results_by_utm tools directly with the adapter's interface inputs.",
  "search-console": "Search Console is connected as the `search-console` MCP server: it stands in for the workspace's search-console adapter and its field mapping, so call its get_queries, get_pages and get_positions tools directly with the adapter's interface inputs.",
};

export function runSystemPrompt(skill: string, treg: boolean, sources: SourceKind[] = []): string {
  return [
    `You are being evaluated running the Artemis plugin skill artemis:${skill}.`,
    "This run is unattended: no person will answer anything in this session.",
    "Follow artemis:conventions section 11a (Unattended runs): never stop to ask; where the skill would ask a question Quiver does not answer, take the most reasonable reading of the request and the workspace, state it as an assumption in one line and continue; list every assumption under the deliverable's Open decisions and raise one answer decision per assumption that changes the result; still end with the decision the skill declares; and only when a required input is missing with no reasonable reading, stop with one answer decision naming exactly what is needed.",
    "The Quiver tools are connected as the `quiver` MCP server (a test workspace).",
    treg
      ? "Treg is connected as the `treg` MCP server: make every Treg call with its call_provider tool (it stands in for https://treg.to/call/<path>), and use catalog_search, catalog_get and balance for the catalog."
      : "Treg is not connected in this workspace.",
    ...sources.map((k) => SOURCE_LINES[k]),
    `Invoke the artemis:${skill} skill with the Skill tool and follow it, together with the conventions it loads.`,
  ].join(" ");
}

function readCalls(file: string): QuiverCall[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as QuiverCall & { at?: string }];
      } catch {
        return [];
      }
    })
    // The fake Quiver and the fake Treg append to the same log; order by time, renumbered.
    .sort((x, y) => String(x.at ?? "").localeCompare(String(y.at ?? "")))
    .map((c, i) => ({ ...c, seq: i + 1 }));
}

async function prepare(skill: string, c: EvalCase, opts: Options, base: Workspace, shipped: Record<string, unknown>[]): Promise<Prepared> {
  const overlay = loadOverlay(opts.pluginDir, skill, c.id);
  let synth: SynthRecord | null = null;
  if (opts.synth !== "off" && (!overlay || overlay.synth)) {
    synth =
      opts.synth === "cache"
        ? readSynth(SYNTH_DIR, skill, c.id, c.prompt)
        : await synthFor(skill, c.id, c.prompt, { cacheDir: SYNTH_DIR, cwd: tmpdir(), timeoutMs: opts.gradeTimeoutMs, ...(opts.graderModel ? { model: opts.graderModel } : {}) });
  }
  const treg = wantsTreg(c, overlay);
  const adapters = skillAdapters(readFileSync(join(opts.pluginDir, "skills", skill, "SKILL.md"), "utf8"));
  const on = Object.fromEntries(SOURCE_KINDS.map((k) => [k, wantsSource(k, adapters, c, overlay)])) as Record<SourceKind, boolean>;
  // Only a source the skill declares is touched: on adds a server (and a mapping when none), off for a ruled-out source drops its mapping.
  const declared = Object.fromEntries(SOURCE_KINDS.filter((k) => adapters.includes(k) || overlay?.sources?.[k] !== undefined).map((k) => [k, on[k]]));
  const workspace = buildEvalWorkspace({ base, shippedRubrics: shipped, synth, overlay, treg, sources: declared });
  return { workspace, prompt: overlay ? stripFixtureNote(c.prompt) : c.prompt, treg, sources: SOURCE_KINDS.filter((k) => on[k]), overlay: Boolean(overlay), synth: synth?.describes_company ? synth : null };
}

async function runEval(skill: string, c: EvalCase, opts: Options, prep: Prepared): Promise<EvalRecord> {
  const started = Date.now();
  const work = mkdtempSync(join(tmpdir(), `artemis-cc-eval-${skill}-${c.id}-`));
  const cwd = join(work, "cwd");
  mkdirSync(cwd);
  const callLog = join(work, "quiver-calls.jsonl");
  const mcpConfig = join(work, "mcp.json");
  const wsFile = join(work, "workspace.json");
  writeFileSync(wsFile, JSON.stringify(prep.workspace));
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        quiver: { command: process.execPath, args: ["--no-warnings", STDIO_SERVER], env: { QUIVER_CALL_LOG: callLog, QUIVER_WORKSPACE_FILE: wsFile, QUIVER_CATALOG_DIR: opts.pluginDir } },
        ...(prep.treg ? { treg: { command: process.execPath, args: ["--no-warnings", TREG_SERVER], env: { TREG_CALL_LOG: callLog, TREG_BRANDS: brandNames(prep.workspace).join(",") } } } : {}),
        ...Object.fromEntries(prep.sources.map((k) => [k, { command: process.execPath, args: ["--no-warnings", SOURCE_SERVER], env: { SOURCE_KIND: k, SOURCE_CALL_LOG: callLog, QUIVER_WORKSPACE_FILE: wsFile } }])),
      },
    }),
  );
  const base: EvalRecord = { skill, id: c.id, prompt: prep.prompt, status: "error", fixture: { overlay: prep.overlay, synth: Boolean(prep.synth), treg: prep.treg, sources: prep.sources }, durationMs: 0, finalText: "", quiverCalls: [], otherToolUses: [], results: [] };
  try {
    const args = [
      "-p", prep.prompt,
      "--plugin-dir", opts.pluginDir,
      "--mcp-config", mcpConfig,
      "--strict-mcp-config",
      // Only the plugin under test: no user/project settings, plugins, skills or MCP servers.
      "--setting-sources", "",
      ...(opts.hooks ? [] : ["--settings", JSON.stringify({ disableAllHooks: true })]),
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
      "--max-turns", String(opts.maxTurns),
      "--no-session-persistence",
      "--append-system-prompt", runSystemPrompt(skill, prep.treg, prep.sources),
      ...(opts.model ? ["--model", opts.model] : []),
    ];
    const run = await runClaude({ args, cwd, timeoutMs: opts.runTimeoutMs });
    const stream = parseStream(run.stdout);
    const calls = readCalls(callLog);
    const subtype = String(stream.result?.["subtype"] ?? (run.timedOut ? "timeout" : "no_result"));
    const record: EvalRecord = {
      ...base,
      runSubtype: subtype,
      ...(typeof stream.result?.["num_turns"] === "number" ? { numTurns: stream.result["num_turns"] as number } : {}),
      ...(typeof stream.result?.["total_cost_usd"] === "number" ? { costUsd: stream.result["total_cost_usd"] as number } : {}),
      finalText: stream.finalText,
      quiverCalls: calls,
      otherToolUses: stream.otherToolUses,
    };
    if (!stream.result) {
      return { ...record, durationMs: Date.now() - started, error: `run produced no result (exit ${run.code}${run.timedOut ? ", timed out" : ""}): ${run.stderr.slice(0, 400)}`, results: c.assertions.map((a) => ({ assertion: a, pass: false, reason: "run failed" })) };
    }
    const runNote = subtype === "success" ? "completed" : `ended early: ${subtype} after ${record.numTurns ?? "?"} turns (limit ${opts.maxTurns})`;
    const results = await gradeRun({ evalCase: { ...c, prompt: prep.prompt }, finalText: stream.finalText, calls, otherToolUses: stream.otherToolUses, runNote, cwd, timeoutMs: opts.gradeTimeoutMs, ...(opts.graderModel ? { model: opts.graderModel } : {}) });
    return { ...record, status: "graded", results, durationMs: Date.now() - started };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...base, durationMs: Date.now() - started, error: message, results: c.assertions.map((a) => ({ assertion: a, pass: false, reason: `harness error: ${message}` })) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>, onDone: (r: R) => void): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
      onDone(out[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function pluginCommit(pluginDir: string): string {
  try {
    return execFileSync("git", ["-C", pluginDir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function summarize(records: EvalRecord[], skills: string[]) {
  return skills.map((skill) => {
    const rs = records.filter((r) => r.skill === skill);
    const assertions = rs.flatMap((r) => r.results);
    const passed = assertions.filter((a) => a.pass).length;
    return { skill, evals: rs.length, errors: rs.filter((r) => r.status === "error").length, assertions: assertions.length, passed, passRate: assertions.length ? passed / assertions.length : 0 };
  });
}

function printRecord(r: EvalRecord): void {
  const head = `${r.results.every((a) => a.pass) && r.status === "graded" ? "PASS" : "FAIL"} ${r.skill} eval ${r.id} (${r.runSubtype ?? "error"}, ${r.numTurns ?? "?"} turns, ${(r.durationMs / 1000).toFixed(0)}s)`;
  const lines = [head, ...(r.error ? [`  error: ${r.error}`] : []), ...r.results.map((a) => `  ${a.pass ? "pass" : "FAIL"} ${a.assertion}${a.pass ? "" : ` -- ${a.reason}`}`)];
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2));
  const jobs = opts.skills.flatMap((skill) =>
    loadEvalCases(join(opts.pluginDir, "skills", skill))
      .filter((c) => !opts.evalIds || opts.evalIds.has(c.id))
      .map((c) => ({ skill, c })),
  );
  if (jobs.length === 0) usage("no evals selected");
  const base = loadFixtureWorkspace(opts.fixtureDir);
  const shipped = loadShippedRubrics(opts.pluginDir);
  if (opts.synthOnly) {
    // Fill fixtures/synth/ for the selected evals without running them.
    await pool(jobs, opts.concurrency, async (j) => ({ j, prep: await prepare(j.skill, j.c, { ...opts, synth: "auto" }, base, shipped) }), ({ j, prep }) =>
      process.stdout.write(`synth ${j.skill} eval ${j.c.id}: ${prep.synth ? "company context" : prep.overlay ? "overlay (no synth)" : "base fixture"}\n`),
    );
    process.exit(0);
  }
  mkdirSync(RESULTS_DIR, { recursive: true });
  const startedAt = new Date().toISOString();
  const file = join(RESULTS_DIR, `${startedAt.replace(/[:.]/g, "-")}-${process.pid}.json`);
  const meta = { startedAt, pluginDir: opts.pluginDir, pluginCommit: pluginCommit(opts.pluginDir), fixtureDir: opts.fixtureDir, model: opts.model ?? "default", graderModel: opts.graderModel ?? "default", maxTurns: opts.maxTurns };
  process.stdout.write(`Running ${jobs.length} evals across ${opts.skills.length} skills, ${opts.concurrency} at a time. Results: ${file}\n`);
  const done: EvalRecord[] = [];
  const save = (finishedAt?: string): void => writeFileSync(file, JSON.stringify({ ...meta, ...(finishedAt ? { finishedAt } : {}), summary: summarize(done, opts.skills), evals: done }, null, 2));
  const runOne = async (j: { skill: string; c: EvalCase }): Promise<EvalRecord> => {
    try {
      return await runEval(j.skill, j.c, opts, await prepare(j.skill, j.c, opts, base, shipped));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { skill: j.skill, id: j.c.id, prompt: j.c.prompt, status: "error", fixture: { overlay: false, synth: false, treg: false }, error: `fixture: ${message}`, durationMs: 0, finalText: "", quiverCalls: [], otherToolUses: [], results: j.c.assertions.map((a) => ({ assertion: a, pass: false, reason: `fixture error: ${message}` })) };
    }
  };
  await pool(jobs, opts.concurrency, runOne, (r) => {
    done.push(r);
    printRecord(r);
    save();
  });
  save(new Date().toISOString());
  const summary = summarize(done, opts.skills);
  process.stdout.write("\nSummary\n");
  for (const s of summary) process.stdout.write(`  ${s.passed === s.assertions && s.errors === 0 ? "PASS" : "FAIL"} ${s.skill}: ${s.passed}/${s.assertions} assertions (${(s.passRate * 100).toFixed(0)}%), ${s.evals} evals${s.errors ? `, ${s.errors} errored` : ""}\n`);
  const total = summary.reduce((a, s) => a + s.assertions, 0);
  const passed = summary.reduce((a, s) => a + s.passed, 0);
  process.stdout.write(`  total: ${passed}/${total} assertions across ${done.length} evals\nResults: ${file}\n`);
  process.exit(passed === total && done.every((r) => r.status === "graded") ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`claude-code-eval: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(2);
});
