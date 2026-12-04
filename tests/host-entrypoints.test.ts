import { createServer, request as httpRequest } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { MAX_SKEW_MS, runBackground, signTimestamped, verifyTimestamped, enqueue } from "../src/hosts/netlify/functions.ts";
import { MAX_BODY_BYTES, railwayHandler } from "../src/hosts/railway/http.ts";
import { cronAuthorized, vercelDefer, vercelWaitUntil } from "../src/hosts/vercel/handler.ts";
import { sign } from "../src/triggers/webhook.ts";

const secret = "run-secret-0123456789";
const now = new Date("2026-11-27T10:00:00Z");

function backgroundRequest(body: string, timestamp: string, signature: string): Request {
  return new Request("https://site.test/.netlify/functions/artemis-run-background", {
    method: "POST",
    headers: { "x-artemis-timestamp": timestamp, "x-hub-signature-256": signature },
    body,
  });
}

describe("Netlify background trigger", () => {
  const deps = (run = vi.fn(async () => undefined)) => ({ env: { ARTEMIS_RUN_SECRET: secret }, now: () => now, jobNames: async () => ["weekly-report"], run });

  it("signs timestamp + body and rejects stale or tampered calls", () => {
    const ts = String(now.getTime());
    const body = '{"job":"weekly-report"}';
    const sig = signTimestamped(secret, ts, body);
    expect(verifyTimestamped(secret, ts, body, sig, now)).toBe(true);
    expect(verifyTimestamped(secret, ts, body + " ", sig, now)).toBe(false);
    expect(verifyTimestamped(secret, String(now.getTime() - MAX_SKEW_MS - 1), body, signTimestamped(secret, String(now.getTime() - MAX_SKEW_MS - 1), body), now)).toBe(false);
    expect(verifyTimestamped(secret, null, body, sig, now)).toBe(false);
    expect(verifyTimestamped(undefined, ts, body, sig, now)).toBe(false);
  });

  it("runs only known jobs, and only for a fresh signed request", async () => {
    const ts = String(now.getTime());
    const ok = '{"job":"weekly-report"}';
    const d = deps();
    expect((await runBackground(backgroundRequest(ok, ts, signTimestamped(secret, ts, ok)), d)).status).toBe(202);
    expect(d.run).toHaveBeenCalledWith({ job: "weekly-report" }, { invocationStartedAt: now.getTime() });
    const unknown = '{"job":"rm-rf"}';
    expect((await runBackground(backgroundRequest(unknown, ts, signTimestamped(secret, ts, unknown)), d)).status).toBe(400);
    const old = String(now.getTime() - 6 * 60_000);
    expect((await runBackground(backgroundRequest(ok, old, signTimestamped(secret, old, ok)), d)).status).toBe(401);
    // The old body-only signature no longer passes.
    expect((await runBackground(backgroundRequest(ok, ts, sign(secret, ok)), d)).status).toBe(401);
    const deploy = JSON.stringify({ deploy: { repo: "acme/app", sha: "abc", kind: "push" } });
    expect((await runBackground(backgroundRequest(deploy, ts, signTimestamped(secret, ts, deploy)), d)).status).toBe(202);
    expect(d.run).toHaveBeenLastCalledWith({ deploy: { repo: "acme/app", sha: "abc", kind: "push" } }, { invocationStartedAt: now.getTime() });
    expect(d.run).toHaveBeenCalledTimes(2);
  });

  it("takes the background function's start at entry, before it loads the job list", async () => {
    let t = now.getTime();
    const ts = String(t);
    const body = '{"job":"weekly-report"}';
    const run = vi.fn(async () => undefined);
    const d = { ...deps(run), now: () => new Date(t), jobNames: async () => ((t += 200_000), ["weekly-report"]) };
    expect((await runBackground(backgroundRequest(body, ts, signTimestamped(secret, ts, body)), d)).status).toBe(202);
    // 200 s went on setup; the limit still counts from the entry.
    expect(run).toHaveBeenCalledWith({ job: "weekly-report" }, { invocationStartedAt: now.getTime() });
  });

  it("enqueue posts a timestamped signature the background function accepts", async () => {
    let captured: Request | undefined;
    const fetch = async (url: string, init?: RequestInit) => {
      captured = new Request(url, init);
      return new Response(null, { status: 202 });
    };
    const res = await enqueue("weekly-report", { env: { ARTEMIS_RUN_SECRET: secret, URL: "https://site.test" }, fetch, now: () => now });
    expect(res.status).toBe(202);
    const run = vi.fn(async () => undefined);
    expect((await runBackground(captured!, { ...deps(run) })).status).toBe(202);
    expect((await enqueue("x", { env: {} })).status).toBe(500);
  });
});

describe("Vercel entry points", () => {
  it("compares the cron secret in constant time and keeps the same answers", () => {
    expect(cronAuthorized("Bearer abc", "abc")).toBe(true);
    expect(cronAuthorized("Bearer abd", "abc")).toBe(false);
    expect(cronAuthorized("Bearer abc", undefined)).toBe(false);
    expect(cronAuthorized(null, "abc")).toBe(false);
  });

  it("runs deferred work with waitUntil when the runtime provides it, inline otherwise", async () => {
    const waited: Promise<unknown>[] = [];
    const g = { [Symbol.for("@vercel/request-context")]: { get: () => ({ waitUntil: (p: Promise<unknown>) => waited.push(p) }) } };
    const wu = vercelWaitUntil(g);
    expect(wu).toBeTypeOf("function");
    const run = vi.fn(async () => undefined);
    await vercelDefer(wu)({ event: { repo: "a/b", sha: "s", kind: "push" }, run });
    expect(waited).toHaveLength(1);
    expect(vercelWaitUntil({})).toBeUndefined();
    await vercelDefer(undefined)({ event: { repo: "a/b", sha: "s", kind: "push" }, run });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("Railway HTTP", () => {
  async function serve(handler: ReturnType<typeof railwayHandler>) {
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const post = (body: string, path = "/api/hooks/deploy") =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        });
        req.on("error", reject);
        req.end(body);
      });
    return { server, post };
  }

  it("caps the body at 1 MB before the signature check and answers errors generically", async () => {
    const webhook = vi.fn(async () => ({ status: 202, body: { accepted: true } }));
    const log = vi.fn();
    const { server, post } = await serve(railwayHandler({ webhook, defer: () => undefined, log }));
    try {
      expect((await post("x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
      expect(webhook).not.toHaveBeenCalled();
      expect(await post("{}")).toEqual({ status: 202, body: '{"accepted":true}' });
      webhook.mockRejectedValueOnce(new Error("secret internals at /srv/app"));
      const failed = await post("{}");
      expect(failed).toEqual({ status: 500, body: '{"error":"internal error"}' });
      expect(log).toHaveBeenCalledWith("webhook.error", { error: "secret internals at /srv/app" });
      expect((await post("{}", "/nope")).status).toBe(404);
    } finally {
      server.close();
    }
  });
});
