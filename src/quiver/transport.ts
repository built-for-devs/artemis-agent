// MCP connection to Quiver: Streamable HTTP with the agent's bearer key, or an in-memory
// pair for tests and `artemis eval`.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { DEFAULT_TIMEOUT_MS } from "../connectors/http.ts";

export interface ToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCallResult {
  isError: boolean;
  text: string;
  structured: unknown;
}

/** The slice of an MCP client the Quiver client uses. */
export interface McpConnection {
  listTools(): Promise<ToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult>;
  /** The text of an MCP resource (a split skill's rubric or example, a reference file). */
  readResource(uri: string): Promise<string>;
  close(): Promise<void>;
}

const CLIENT_INFO = { name: "artemis-agent", version: "0.1.0" };

/** Each MCP request (connect, list, call) gives up after timeoutMs (the SDK raises RequestTimeout). */
export async function connectTransport(transport: Transport, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<McpConnection> {
  const client = new Client(CLIENT_INFO);
  const opts = { timeout: timeoutMs };
  await client.connect(transport, opts);
  return {
    async listTools() {
      const out: ToolInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, opts);
        for (const t of page.tools) {
          out.push({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema as Record<string, unknown> });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },
    async callTool(name, args) {
      const res = await client.callTool({ name, arguments: args }, undefined, opts);
      const content = Array.isArray(res.content) ? (res.content as { type: string; text?: string }[]) : [];
      const text = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      return { isError: Boolean(res.isError), text, structured: res.structuredContent ?? null };
    },
    async readResource(uri) {
      const res = await client.readResource({ uri }, opts);
      return res.contents
        .map((c) => ("text" in c && typeof c.text === "string" ? c.text : ""))
        .join("\n");
    },
    async close() {
      await client.close();
    },
  };
}

export async function connectHttp(url: string, key: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<McpConnection> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  try {
    return await connectTransport(transport, timeoutMs);
  } catch (err) {
    await transport.close().catch(() => undefined);
    throw err;
  }
}
