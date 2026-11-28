import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { TregClient } from "../src/adapters/treg/index.ts";
import { parseConfig } from "../src/config.ts";
import { Outbound } from "../src/connectors/index.ts";
import { requestJson, timedFetch } from "../src/connectors/http.ts";
import { QuiverUnreachableError, TimeoutError } from "../src/errors.ts";
import { postWebhook } from "../src/notify/index.ts";
import { QuiverClient } from "../src/quiver/client.ts";
import { makeConfig } from "./helpers.ts";

/** A fetch that never answers until its signal aborts. */
const hanging = async (_url: string, init?: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });

describe("every outbound HTTP call has a timeout", () => {
  it("defaults to 30 s and is configurable", () => {
    expect(makeConfig().http.timeoutMs).toBe(30_000);
    expect(parseConfig({ quiver: { url: "https://q.test/mcp", key: "k" }, models: { keys: { anthropic: "a" } }, http: { timeoutMs: 5000 } }).http.timeoutMs).toBe(5000);
  });

  it("connector requests time out with TimeoutError", async () => {
    await expect(requestJson("github", "https://api.github.com/x", { fetch: hanging, timeoutMs: 20 })).rejects.toBeInstanceOf(TimeoutError);
    await expect(timedFetch(hanging, 20, "svc")("https://x.test")).rejects.toThrow(/svc timed out after 20 ms/);
    const out = new Outbound({ config: makeConfig({ connectors: { x: "x_token_123456" }, http: { timeoutMs: 20 } }), fetch: hanging });
    await expect(out.execute({ connector: "x", op: "post", text: "hi" }, { decisionId: "d1" })).rejects.toBeInstanceOf(TimeoutError);
  });

  it("Treg and the notify webhook time out", async () => {
    await expect(new TregClient({ token: "t", fetch: hanging, timeoutMs: 20 }).call("a/b")).rejects.toBeInstanceOf(TimeoutError);
    expect(await postWebhook("https://hooks.test/x", "hi", hanging, 20)).toBe(false);
  });

  it("the Quiver transport times out and reports Quiver unreachable", async () => {
    const server = createServer(() => undefined); // accepts, never answers
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    try {
      const started = Date.now();
      await expect(QuiverClient.connect(url, "k", 100)).rejects.toBeInstanceOf(QuiverUnreachableError);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
