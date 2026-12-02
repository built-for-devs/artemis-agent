// Dev tool: serves the in-process FakeQuiver's tools over MCP stdio so `claude -p` can
// connect to it as the `quiver` server. Loads the fixture workspace and appends every call
// it receives to the JSON-lines file named by QUIVER_CALL_LOG, for the grader.
//
// Env:
//   QUIVER_WORKSPACE_FILE  the whole workspace as one JSON object (what run.ts writes per eval)
//   QUIVER_FIXTURE_DIR     fixture workspace directory, when no workspace file is given
//                          (default: fixtures/workspace in this repo)
//   QUIVER_CALL_LOG        JSON-lines file to append calls to (required)
//   QUIVER_CATALOG_DIR     an Artemis catalog checkout served by list_skills, get_skill and
//                          the skill resources (optional)
import { appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { FakeQuiver, loadFixtureWorkspace, loadWorkspaceFile } from "../../src/eval/fake-quiver.ts";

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
  const wsFile = process.env["QUIVER_WORKSPACE_FILE"];
  const ws = wsFile ? loadWorkspaceFile(wsFile) : loadFixtureWorkspace(process.env["QUIVER_FIXTURE_DIR"] ?? join(REPO_ROOT, "fixtures", "workspace"));
  const catalogDir = process.env["QUIVER_CATALOG_DIR"];
  const fake = new FakeQuiver(ws, catalogDir ? { catalogDir } : {});
  let seq = 0;

  const server = new Server({ name: "quiver", version: "0.0.0-fake" }, { capabilities: { tools: {}, resources: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: fake.listTools() }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({ contents: [{ uri: req.params.uri, mimeType: "text/markdown", text: await fake.readResource(req.params.uri) }] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    seq += 1;
    let res: { isError: boolean; text: string };
    try {
      res = await fake.callTool(tool, args);
    } catch (err) {
      res = { isError: true, text: err instanceof Error ? err.message : String(err) };
    }
    logCall(logFile, { seq, at: new Date().toISOString(), tool, args, ok: !res.isError, result: res.text.slice(0, MAX_LOGGED_RESULT) });
    return { ...(res.isError ? { isError: true } : {}), content: [{ type: "text" as const, text: res.text }] };
  });

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`fake-quiver-stdio: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
