// MCP connection to Quiver: Streamable HTTP with the agent's bearer key, or an in-memory
// pair for tests and `artemis eval`.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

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
  close(): Promise<void>;
}

const CLIENT_INFO = { name: "artemis-agent", version: "0.1.0" };

export async function connectTransport(transport: Transport): Promise<McpConnection> {
  const client = new Client(CLIENT_INFO);
  await client.connect(transport);
  return {
    async listTools() {
      const out: ToolInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        for (const t of page.tools) {
          out.push({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema as Record<string, unknown> });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },
    async callTool(name, args) {
      const res = await client.callTool({ name, arguments: args });
      const content = Array.isArray(res.content) ? (res.content as { type: string; text?: string }[]) : [];
      const text = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      return { isError: Boolean(res.isError), text, structured: res.structuredContent ?? null };
    },
    async close() {
      await client.close();
    },
  };
}

export async function connectHttp(url: string, key: string): Promise<McpConnection> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  return connectTransport(transport);
}
