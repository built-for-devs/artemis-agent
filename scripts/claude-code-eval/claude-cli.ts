// Spawns `claude -p` and collects its output. Dev tool only; nothing in src/ imports it.
import { spawn } from "node:child_process";

export interface ClaudeRun {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

export interface ClaudeRunOptions {
  args: string[];
  cwd: string;
  /** Written to stdin (the prompt when it is not in args); stdin is closed either way. */
  stdin?: string;
  timeoutMs: number;
  bin?: string;
}

export function runClaude(opts: ClaudeRunOptions): Promise<ClaudeRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.bin ?? process.env["CLAUDE_BIN"] ?? "claude", opts.args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, opts.timeoutMs);
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    });
    child.stdin.end(opts.stdin ?? "");
  });
}

export interface StreamSummary {
  result: Record<string, unknown> | null;
  finalText: string;
  /** Non-Quiver tool uses (Skill, Write, Bash, ...) with a short input preview. */
  otherToolUses: { name: string; input: string }[];
  mcpServers: unknown;
}

/** Parses `--output-format stream-json --verbose` output. */
export function parseStream(stdout: string): StreamSummary {
  const events: Record<string, any>[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // A non-JSON line (a warning) is not an event.
    }
  }
  const result = [...events].reverse().find((e) => e["type"] === "result") ?? null;
  const init = events.find((e) => e["type"] === "system" && e["subtype"] === "init");
  const otherToolUses: { name: string; input: string }[] = [];
  for (const e of events) {
    if (e["type"] !== "assistant" || e["parent_tool_use_id"]) continue;
    for (const block of (e["message"]?.["content"] as Record<string, any>[] | undefined) ?? []) {
      if (block["type"] !== "tool_use" || /^mcp__(quiver|treg)__/.test(String(block["name"]))) continue;
      otherToolUses.push({ name: String(block["name"]), input: JSON.stringify(block["input"] ?? {}).slice(0, 300) });
    }
  }
  return { result, finalText: typeof result?.["result"] === "string" ? result["result"] : "", otherToolUses, mcpServers: init?.["mcp_servers"] ?? null };
}
