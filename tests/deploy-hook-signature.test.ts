import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeConfig } from "./helpers.ts";

const loadConfig = vi.hoisted(() => vi.fn());
vi.mock("../src/config.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/config.ts")>()), loadConfig }));

const { POST } = await import("../src/hosts/vercel/handler.ts");
const { deployHook } = await import("../src/hosts/netlify/functions.ts");
const { sign, signatureWellFormed } = await import("../src/triggers/webhook.ts");

const secret = "deploy-hook-secret-0123456789";
const body = JSON.stringify({ zen: "ping" });

function delivery(signature?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json", "x-github-event": "ping" };
  if (signature !== undefined) headers["x-hub-signature-256"] = signature;
  return new Request("https://app.test/api/hooks/deploy", { method: "POST", headers, body });
}

const hosts = [
  ["vercel", (r: Request) => POST(r)],
  ["netlify", (r: Request) => deployHook(r)],
] as const;

describe("deploy hook signature shape", () => {
  beforeEach(() => {
    loadConfig.mockReset();
    loadConfig.mockResolvedValue(makeConfig({ watch: { deployHookSecret: secret } }));
  });

  it("accepts only sha256= and 64 lowercase hex characters", () => {
    expect(signatureWellFormed(sign(secret, body))).toBe(true);
    expect(signatureWellFormed(undefined)).toBe(false);
    expect(signatureWellFormed("")).toBe(false);
    expect(signatureWellFormed("sha1=abc")).toBe(false);
    expect(signatureWellFormed(`sha256=${"g".repeat(64)}`)).toBe(false);
    expect(signatureWellFormed(`sha256=${"a".repeat(63)}`)).toBe(false);
    expect(signatureWellFormed(`${sign(secret, body)} `)).toBe(false);
  });

  for (const [host, handle] of hosts) {
    it(`${host}: refuses a missing or malformed header with 401 when the hook is on`, async () => {
      for (const signature of [undefined, "", "sha256=nothex", "Bearer abc"]) {
        const res = await handle(delivery(signature));
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "bad signature" });
      }
    });

    it(`${host}: answers 503 while no deploy hook secret is configured, whatever the signature`, async () => {
      loadConfig.mockResolvedValue(makeConfig());
      for (const signature of [undefined, "Bearer abc", sign(secret, body)]) {
        const res = await handle(delivery(signature));
        expect(res.status).toBe(503);
        expect(((await res.json()) as { error: string }).error).toMatch(/deploy hook is off/);
      }
    });

    it(`${host}: loads the config and verifies a well-formed header`, async () => {
      const wrong = await handle(delivery(sign("another-secret-0123456789", body)));
      expect(wrong.status).toBe(401);
      const right = await handle(delivery(sign(secret, body)));
      expect(right.status).toBe(202);
      expect(await right.json()).toEqual({ ignored: true });
      expect(loadConfig).toHaveBeenCalledTimes(2);
    });
  }
});
