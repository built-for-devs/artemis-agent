// Grades one eval run with a second `claude -p` call: no tools, no plugin, no MCP servers.
import { z } from "zod";
import type { EvalCase } from "../../src/eval/index.ts";
import { extractJson } from "../../src/util/json.ts";
import { runClaude } from "./claude-cli.ts";

export interface AssertionResult {
  assertion: string;
  pass: boolean;
  reason: string;
}

export interface QuiverCall {
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: string;
}

const GradeSchema = z.object({ results: z.array(z.object({ assertion: z.string(), pass: z.boolean(), reason: z.string().default("") })) });

const JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: { assertion: { type: "string" }, pass: { type: "boolean" }, reason: { type: "string" } },
        required: ["assertion", "pass", "reason"],
      },
    },
  },
  required: ["results"],
});

const GRADER_SYSTEM = [
  "You grade one run of an AI marketing skill against plain-English assertions.",
  "The run was unattended: it was told no person would answer and to follow the plugin's unattended-run rule (state assumptions, keep going, raise answer decisions for assumptions, and still end with the skill's declared decision). An assertion about a later step passes only when the run did that step; stopping to ask passes only when the assertion allows it.",
  "Judge only from the evidence given: the final text, the MCP tool-call log (every Quiver call, and every Treg, analytics and search console call prefixed treg., analytics. or search-console., with arguments and results) and the other tool uses. A claim in the final text that a tool was called counts for nothing unless the log shows the call.",
  "Return one result per assertion, in the order given, with the assertion text copied exactly and a one-line reason.",
].join(" ");

const MAX_LOG_CHARS = 60_000;
// Large enough to show a whole get_context result, so assertions about reading context fields can be judged.
const MAX_RESULT_CHARS = 3000;

function formatCalls(calls: QuiverCall[]): string {
  if (calls.length === 0) return "(no MCP calls)";
  const text = calls.map((c) => `${c.seq}. ${c.tool}(${JSON.stringify(c.args)}) -> ${c.ok ? "ok" : "ERROR"}: ${c.result.slice(0, MAX_RESULT_CHARS)}`).join("\n");
  return text.length > MAX_LOG_CHARS ? `${text.slice(0, MAX_LOG_CHARS)}\n...(truncated)` : text;
}

export interface GradeInput {
  evalCase: EvalCase;
  finalText: string;
  calls: QuiverCall[];
  otherToolUses: { name: string; input: string }[];
  runNote: string;
  cwd: string;
  timeoutMs: number;
  model?: string;
}

export function buildGradePrompt(g: GradeInput): string {
  const c = g.evalCase;
  return [
    `## Prompt the person sent\n${c.prompt}`,
    `## Expected output\n${c.expected_output || "(none given)"}`,
    `## Assertions\n${c.assertions.map((a, i) => `${i + 1}. ${a}`).join("\n")}`,
    `## Run status\n${g.runNote}`,
    `## MCP tool calls (Quiver; Treg, analytics and search console prefixed treg., analytics., search-console.), in order\n${formatCalls(g.calls)}`,
    `## Other tool uses\n${g.otherToolUses.map((t) => `- ${t.name} ${t.input}`).join("\n") || "(none)"}`,
    `## Final text\n${g.finalText || "(empty)"}`,
  ].join("\n\n");
}

export async function gradeRun(g: GradeInput): Promise<AssertionResult[]> {
  const assertions = g.evalCase.assertions;
  if (assertions.length === 0) return [];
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
    "--system-prompt", GRADER_SYSTEM,
    "--json-schema", JSON_SCHEMA,
    ...(g.model ? ["--model", g.model] : []),
  ];
  const run = await runClaude({ args, cwd: g.cwd, stdin: buildGradePrompt(g), timeoutMs: g.timeoutMs });
  if (run.timedOut) throw new Error("grader timed out");
  if (run.code !== 0) throw new Error(`grader exited ${run.code}: ${(run.stderr || run.stdout).slice(0, 400)}`);
  const out = JSON.parse(run.stdout) as Record<string, unknown>;
  const raw = out["structured_output"] ?? extractJson(String(out["result"] ?? ""));
  const graded = GradeSchema.parse(raw).results;
  return assertions.map((assertion, i) => {
    const g2 = graded.find((r) => r.assertion.trim() === assertion.trim()) ?? graded[i];
    return { assertion, pass: g2?.pass ?? false, reason: g2?.reason ?? "not graded" };
  });
}
