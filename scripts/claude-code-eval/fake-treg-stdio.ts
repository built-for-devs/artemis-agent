// Dev tool: a minimal fake Treg MCP server for `claude -p` evals. It exposes the treg adapter's
// four operations (call_provider, catalog_search, catalog_get, balance) with canned answers for
// the paths in the plugin's adapters/treg/references/paths.md, and appends every call to the
// same JSON-lines log as the fake Quiver (tool names prefixed "treg.").
//
// Env:
//   TREG_CALL_LOG  JSON-lines file to append calls to (required)
//   TREG_BRANDS    comma-separated brand then competitor names the canned answers mention
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { answerTreg, CATALOG } from "./fake-treg.ts";

const MAX_LOGGED_RESULT = 4000;
let balanceMicro = 25_000_000;

const TOOLS = [
  {
    name: "call_provider",
    description:
      "Call a Treg catalog tool or provider path (stands in for https://treg.to/call/<path>). path: a catalog id such as treg.ai-search.chatgpt.scrape, or <provider>/<provider path> such as dataforseo/serp/google/organic/live/advanced. Returns { body, cost_usd, call_id, served_by }; body is the provider's body unchanged.",
    inputSchema: {
      type: "object" as const,
      properties: {
        path: { type: "string" },
        method: { type: "string", enum: ["GET", "POST", "PATCH", "DELETE"] },
        query: { type: "object" },
        body: {},
        idempotency_key: { type: "string" },
        max_cost_usd: { type: "number" },
        route_headers: { type: "object" },
      },
      required: ["path"],
    },
  },
  { name: "catalog_search", description: "Search the Treg catalog for tools that do a job. Returns { verdict, results: [{ id, job, price_usd, name }] }.", inputSchema: { type: "object" as const, properties: { query: { type: "string" }, added_within_days: { type: "number" }, sort: { type: "string" }, limit: { type: "number" } } } },
  { name: "catalog_get", description: "Get one catalog tool: summary, price, params, upstream, limits, docs.", inputSchema: { type: "object" as const, properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "balance", description: "The team's Treg balance.", inputSchema: { type: "object" as const, properties: {} } },
];

type Row = Record<string, unknown>;

function handle(name: string, args: Row, brands: string[]): { isError: boolean; text: string } {
  if (name === "call_provider") {
    const ceiling = typeof args["max_cost_usd"] === "number" ? args["max_cost_usd"] : undefined;
    const ans = answerTreg({ path: String(args["path"] ?? ""), method: String(args["method"] ?? "GET"), query: (args["query"] as Row) ?? {}, body: args["body"] }, brands);
    if (ceiling !== undefined && ans.costUsd > ceiling) return { isError: true, text: JSON.stringify({ status: 402, error: "route_max_cost", message: `The call would cost $${ans.costUsd}, over the ceiling of $${ceiling}. Nothing was charged.` }) };
    if (ans.status >= 400) return { isError: true, text: JSON.stringify({ status: ans.status, body: ans.body }) };
    balanceMicro -= Math.round(ans.costUsd * 1e6);
    return { isError: false, text: JSON.stringify({ body: ans.body, cost_usd: ans.costUsd, call_id: `call_${Date.now().toString(36)}`, served_by: ans.servedBy }) };
  }
  if (name === "catalog_search") {
    const words = String(args["query"] ?? "").toLowerCase().split(/\W+/).filter(Boolean);
    const results = CATALOG.filter((c) => words.length === 0 || words.some((w) => `${c.id} ${c.job} ${c.name}`.toLowerCase().includes(w))).slice(0, Number(args["limit"] ?? 25));
    return { isError: false, text: JSON.stringify({ verdict: results.length ? "match" : "none", results }) };
  }
  if (name === "catalog_get") {
    const c = CATALOG.find((x) => x.id === args["id"]);
    if (!c) return { isError: true, text: `No catalog tool '${String(args["id"])}'.` };
    return { isError: false, text: JSON.stringify({ id: c.id, summary: c.name, price: c.price_usd, requires: [], params: [], upstream: c.id, limits: null, docs: "adapters/treg/references/paths.md", call: `https://treg.to/call/${c.id}` }) };
  }
  if (name === "balance") return { isError: false, text: JSON.stringify({ balance_usd: balanceMicro / 1e6, balance_micro: balanceMicro }) };
  return { isError: true, text: `unknown tool ${name}` };
}

async function main(): Promise<void> {
  const logFile = process.env["TREG_CALL_LOG"];
  if (!logFile) {
    process.stderr.write("fake-treg-stdio: TREG_CALL_LOG is required\n");
    process.exit(2);
  }
  const brands = (process.env["TREG_BRANDS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  let seq = 0;
  const server = new Server({ name: "treg", version: "0.0.0-fake" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Row;
    const res = handle(req.params.name, args, brands);
    seq += 1;
    try {
      appendFileSync(logFile, `${JSON.stringify({ seq: 10_000 + seq, at: new Date().toISOString(), tool: `treg.${req.params.name}`, args, ok: !res.isError, result: res.text.slice(0, MAX_LOGGED_RESULT) })}\n`);
    } catch (err) {
      process.stderr.write(`fake-treg-stdio: could not write call log: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    return { ...(res.isError ? { isError: true } : {}), content: [{ type: "text" as const, text: res.text }] };
  });
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`fake-treg-stdio: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
