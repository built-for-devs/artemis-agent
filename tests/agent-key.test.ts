// Agent-key detection: code comments on a pending decision only with positive evidence that the
// key is an Agent MCP key, because Quiver takes a person's comment on a pending decision as an answer.
import { describe, expect, it } from "vitest";
import { QuiverClient } from "../src/quiver/client.ts";
import type { McpConnection } from "../src/quiver/transport.ts";

function clientListing(names: string[] | Error): QuiverClient {
  const conn: McpConnection = {
    listTools: async () => {
      if (names instanceof Error) throw names;
      return names.map((name) => ({ name, description: "", inputSchema: { type: "object" } })) as never;
    },
    callTool: async () => ({ content: [] }) as never,
    readResource: async () => "",
    close: async () => undefined,
  };
  return new QuiverClient(conn);
}

describe("QuiverClient.isAgentKey", () => {
  it("is true only for a list with create_decision and comment_decision and without answer_decision", async () => {
    expect(await clientListing(["create_decision", "comment_decision", "get_decision"]).isAgentKey()).toBe(true);
  });

  it("is false for an empty tool list", async () => {
    expect(await clientListing([]).isAgentKey()).toBe(false);
  });

  it("is false when the list is missing comment_decision or create_decision", async () => {
    expect(await clientListing(["create_decision", "get_decision"]).isAgentKey()).toBe(false);
    expect(await clientListing(["comment_decision", "get_decision"]).isAgentKey()).toBe(false);
    expect(await clientListing(["list_jobs", "spend"]).isAgentKey()).toBe(false);
  });

  it("is false for a person key, which lists answer_decision", async () => {
    expect(await clientListing(["create_decision", "comment_decision", "answer_decision"]).isAgentKey()).toBe(false);
  });

  it("is false when the tool list cannot be read", async () => {
    expect(await clientListing(new Error("offline")).isAgentKey()).toBe(false);
  });
});
