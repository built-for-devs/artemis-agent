// Dev tool: serves the in-process FakeQuiver's tools over MCP stdio so `claude -p` can
// connect to it as the `quiver` server. Loads the fixture workspace and appends every call
// it receives to the JSON-lines file named by QUIVER_CALL_LOG, for the grader.
//
// Env:
//   QUIVER_FIXTURE_DIR  fixture workspace (default: fixtures/workspace in this repo)
//   QUIVER_CALL_LOG     JSON-lines file to append calls to (required)
import { appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { FakeQuiver, loadFixtureWorkspace } from "../../src/eval/fake-quiver.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAX_LOGGED_RESULT = 4000;

interface CallLogEntry {
  seq: number;
  at: string;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    process.stderr.write(`fake-quiver-stdio: ${name} is required\n`);
    process.exit(2);
  }
  return value;
}

function logCall(file: string, entry: CallLogEntry): void {
  try {
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch (err) {
    process.stderr.write(`fake-quiver-stdio: could not write call log: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

async function main(): Promise<void> {
  const logFile = requireEnv("QUIVER_CALL_LOG");
  const fixtureDir = process.env["QUIVER_FIXTURE_DIR"] ?? join(REPO_ROOT, "fixtures", "workspace");
  const fake = new FakeQuiver(loadFixtureWorkspace(fixtureDir));
  let seq = 0;

  const server = new Server({ name: "quiver", version: "0.0.0-fake" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(fake.tools).map(([name, spec]) => ({
      name,
      description: spec.description,
      inputSchema: { type: "object" as const, properties: {}, additionalProperties: true },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    seq += 1;
    const entry = (ok: boolean, result: string): CallLogEntry => ({ seq, at: new Date().toISOString(), tool, args, ok, result: result.slice(0, MAX_LOGGED_RESULT) });
    const spec = fake.tools[tool];
    if (!spec) {
      const text = `unknown tool ${tool}`;
      logCall(logFile, entry(false, text));
      return { isError: true, content: [{ type: "text" as const, text }] };
    }
    try {
      const text = JSON.stringify((await spec.handler(args)) ?? null);
      logCall(logFile, entry(true, text));
      return { content: [{ type: "text" as const, text }] };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      logCall(logFile, entry(false, text));
      return { isError: true, content: [{ type: "text" as const, text }] };
    }
  });

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`fake-quiver-stdio: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
