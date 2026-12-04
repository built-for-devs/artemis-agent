import { join } from "node:path";
import { parseConfig, type ArtemisConfig, type ArtemisConfigInput } from "../src/config.ts";
import { FakeQuiver, loadFixtureWorkspace, type FakeQuiverOptions, type Workspace } from "../src/eval/fake-quiver.ts";
import type { AdapterFactory } from "../src/gateway/index.ts";
import type { CompletionRequest, ProviderAdapter, ProviderResult } from "../src/gateway/types.ts";
import { LocalSkillSource } from "../src/skills/loader.ts";

export const ROOT = join(import.meta.dirname, "..");
/** A catalog checkout in the artemis repo's shape (skills/, adapters/). */
export const CATALOG = join(import.meta.dirname, "fixtures", "catalog");
/** The fixture catalog read from disk, the ARTEMIS_SKILLS_DIR path. */
export const LOCAL = new LocalSkillSource(CATALOG);
export const FIXTURE_WORKSPACE = join(ROOT, "fixtures", "workspace");

export function makeConfig(overrides: Partial<ArtemisConfigInput> = {}): ArtemisConfig {
  return parseConfig({
    quiver: { url: "https://quiver.test/api/mcp", key: "qk_agent_secret_123" },
    models: { keys: { anthropic: "sk-ant-test-key-0000000000" } },
    timezone: "Europe/Dublin",
    logs: { dir: join(ROOT, "runs-test") },
    ...overrides,
  });
}

export type Script = ProviderResult | ((req: CompletionRequest) => ProviderResult);

/** A provider adapter that replays scripted results and records every request. */
export class ScriptedAdapter implements ProviderAdapter {
  readonly requests: { model: string; req: CompletionRequest }[] = [];
  private readonly script: Script[];
  private readonly fallback: Script | undefined;
  constructor(script: Script[], fallback?: Script) {
    this.script = [...script];
    this.fallback = fallback;
  }
  async complete(model: string, req: CompletionRequest): Promise<ProviderResult> {
    this.requests.push({ model, req });
    const next = this.script.shift() ?? this.fallback;
    if (!next) throw new Error(`script exhausted at request ${this.requests.length} (${req.purpose})`);
    return typeof next === "function" ? next(req) : next;
  }
}

export function factoryFor(adapter: ProviderAdapter): AdapterFactory {
  return () => adapter;
}

export function text(t: string, usage = { inputTokens: 1000, outputTokens: 200 }): ProviderResult {
  return { text: t, toolCalls: [], usage, stopReason: "end_turn" };
}

export function toolCall(name: string, input: Record<string, unknown>, id = `call_${name}`): ProviderResult {
  return { text: "", toolCalls: [{ id, name, input }], usage: { inputTokens: 1000, outputTokens: 100 }, stopReason: "tool_use" };
}

export function finish(input: Record<string, unknown>): ProviderResult {
  return toolCall("finish", { output: "", headline: "1 output", line: "Drafted.", ...input }, "call_finish");
}

export function judge(scores: number[], sureNoHit = false): ProviderResult {
  return text(
    JSON.stringify({
      dimensions: scores.map((s, i) => ({ name: ["Specificity", "Voice", "Third", "Fourth"][i], score: s, reason: `reason ${i}` })),
      sure_yes: [{ line: "Cites a proof point by name", pass: true }],
      sure_no: [{ line: "Uses a word from wordsToAvoid", hit: sureNoHit, evidence: sureNoHit ? "seamless" : "" }],
      biggest_reason: "Voice drifts in the close",
      shape: "Strong on specifics.",
    }),
  );
}

export function workspace(): Workspace {
  // The fixture seeds decisions and runs for the plugin evals; these tests drive run state and
  // decisions from empty.
  const ws = { ...loadFixtureWorkspace(FIXTURE_WORKSPACE), decisions: [], runs: [], jobs: [] };
  ws.rubrics.push(
    {
      output_type: "demo-post",
      audience: "any",
      high: 8,
      low: 5,
      dimensions: [
        { name: "Specificity", scored: "numbers", score_guide: "0..5", maps_to: "Discovery" },
        { name: "Voice", scored: "voice", score_guide: "0..5", maps_to: "Cross-cutting" },
      ],
      sure_yes: ["Cites a proof point by name"],
      sure_no: ["Uses a word from wordsToAvoid"],
      shape_prompt: "Two sentences.",
    },
    {
      output_type: "demo-report",
      audience: "any",
      high: 8,
      low: 5,
      dimensions: [
        { name: "Specificity", scored: "numbers", score_guide: "0..5", maps_to: "Discovery" },
        { name: "Voice", scored: "voice", score_guide: "0..5", maps_to: "Cross-cutting" },
      ],
      sure_yes: [],
      sure_no: ["Uses a word from wordsToAvoid"],
      shape_prompt: "Two sentences.",
    },
  );
  return ws;
}

export async function fakeQuiver(opts: FakeQuiverOptions = {}, ws: Workspace = workspace()) {
  const fake = new FakeQuiver(ws, { catalogDir: CATALOG, ...opts });
  const client = await fake.connect();
  return { fake, client };
}

export function fixedNow(iso = "2026-11-27T10:00:00.000Z"): () => Date {
  return () => new Date(iso);
}

/** Model providers' models-list endpoints, which doctor calls to test each key. */
const MODEL_LIST_URLS = ["https://api.anthropic.com/v1/models", "https://api.openai.com/v1/models", "https://generativelanguage.googleapis.com/v1beta/models", "https://openrouter.ai/api/v1/key"];

/**
 * A fetch for doctor tests: models-list calls answer `modelStatus` (200 by default), anything
 * else goes to `rest` (which defaults to a 404). No test reaches a live service.
 */
export function doctorFetch(rest: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("not found", { status: 404 }), modelStatus = 200) {
  const calls: string[] = [];
  const fn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(url);
    if (MODEL_LIST_URLS.some((u) => url.startsWith(u))) return modelStatus === 200 ? Response.json({ data: [] }) : new Response("invalid x-api-key", { status: modelStatus });
    return rest(url, init);
  };
  return Object.assign(fn, { calls });
}

/** Tools Quiver hides from an Agent MCP key (besides settings, delete and archive tools). */
export const AGENT_HIDDEN_TOOLS = ["apply_context_update", "action_proposal", "restore_context_version", "answer_decision", "remember"];

/** The fake Quiver as an Agent MCP key sees it: the person-only tools are not listed. */
export async function agentQuiver(opts: FakeQuiverOptions = {}, ws: Workspace = workspace()) {
  return fakeQuiver(opts, { ...ws, settings: { ...ws.settings, agentKey: true, removeTools: [...(ws.settings.removeTools ?? []), ...AGENT_HIDDEN_TOOLS] } });
}
