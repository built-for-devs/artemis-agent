// Step 4: the in-process agent loop. One code path on every host: the gateway, the job's
// tools, a turn limit and the job's deadline. Never shells out to a CLI agent.
import { TimeoutError } from "../errors.ts";
import type { Gateway } from "../gateway/index.ts";
import type { Message, Part, Tier } from "../gateway/types.ts";
import type { FinishPayload, ToolRegistry } from "./tools.ts";

export interface LoopResult {
  finish: FinishPayload;
  turns: number;
  toolCalls: string[];
  transcript: Message[];
}

export interface LoopOptions {
  gateway: Gateway;
  registry: ToolRegistry;
  system: string;
  user: string;
  tier?: Tier;
  maxTurns?: number;
  deadline?: number;
  now?: () => number;
}

export async function agentLoop(opts: LoopOptions): Promise<LoopResult> {
  const maxTurns = opts.maxTurns ?? 40;
  const now = opts.now ?? Date.now;
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: opts.user }] }];
  const toolCalls: string[] = [];
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (opts.deadline && now() > opts.deadline) throw new TimeoutError(`job timeout reached after ${turn - 1} turns`);
    const res = await opts.gateway.complete({
      tier: opts.tier ?? "draft",
      purpose: "agent-loop",
      // Every turn resends the same tools and system prompt plus a growing history.
      cache: true,
      system: opts.system,
      messages,
      tools: opts.registry.defs,
    });
    const assistant: Part[] = [];
    if (res.text) assistant.push({ type: "text", text: res.text });
    for (const c of res.toolCalls) assistant.push({ type: "tool_call", id: c.id, name: c.name, input: c.input });
    messages.push({ role: "assistant", content: assistant });

    if (res.toolCalls.length === 0) {
      // A plain answer with no finish call: treat the text as the output.
      return {
        finish: { output: res.text, nothing_new: false, headline: "", line: "", noted: [], produced: [], decisions: [] },
        turns: turn,
        toolCalls,
        transcript: messages,
      };
    }
    const results: Part[] = [];
    for (const call of res.toolCalls) {
      toolCalls.push(call.name);
      const r = await opts.registry.execute(call);
      results.push({ type: "tool_result", id: call.id, name: call.name, output: r.output, isError: r.isError });
    }
    messages.push({ role: "user", content: results });
    if (opts.registry.finished) return { finish: opts.registry.finished, turns: turn, toolCalls, transcript: messages };
  }
  throw new TimeoutError(`agent loop hit ${maxTurns} turns without calling finish`);
}
