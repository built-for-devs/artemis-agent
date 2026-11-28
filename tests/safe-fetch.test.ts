import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isBlockedIp, nodeTransport, safeFetch, type PageTransport, type Resolver } from "../src/runner/safe-fetch.ts";
import { fetchPage } from "../src/runner/tools.ts";

const publicDns: Resolver = async (host) => {
  const table: Record<string, { address: string; family: 4 | 6 }[]> = {
    "relaywire.dev": [{ address: "93.184.216.34", family: 4 }],
    "v6.relaywire.dev": [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }],
    "rebind.test": [{ address: "10.0.0.5", family: 4 }],
    "mixed.test": [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
    "meta.test": [{ address: "169.254.169.254", family: 4 }],
  };
  const hit = table[host];
  if (!hit) throw new Error(`ENOTFOUND ${host}`);
  return hit;
};

function body(text: string): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield new TextEncoder().encode(text);
  })();
}

describe("blocked addresses", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.100.100.200",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "168.63.129.16",
    "::1",
    "::",
    "fe80::1",
    "fe80::1%eth0",
    "fc00::1",
    "fd00:ec2::254",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::127.0.0.1",
    "64:ff9b::a00:1",
    "2002:7f00:1::",
    "2002:a9fe:a9fe::1",
    "2001:0:4136:e378:8000:63bf:f5ff:fffe",
    "2001:0:a00:1::1",
    "not-an-ip",
  ])("blocks %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each(["93.184.216.34", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946", "::ffff:8.8.8.8", "2002:808:808::1", "64:ff9b::808:808"])("allows %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(false);
  });
});

describe("safeFetch", () => {
  it("resolves the host, pins the resolved address and returns the page", async () => {
    const seen: { host: string; address: string }[] = [];
    const transport: PageTransport = async (req) => {
      seen.push({ host: req.url.hostname, address: req.address });
      return { status: 200, headers: { "content-type": "text/plain" }, body: body("hello") };
    };
    const res = await safeFetch("https://relaywire.dev/llms.txt", { headers: {} }, { resolve: publicDns, transport });
    expect(res).toMatchObject({ status: 200, body: "hello", truncated: false, url: "https://relaywire.dev/llms.txt" });
    expect(seen).toEqual([{ host: "relaywire.dev", address: "93.184.216.34" }]);
  });

  it("rejects hosts that resolve to private, metadata or mixed addresses", async () => {
    const transport: PageTransport = async () => ({ status: 200, headers: {}, body: body("secret") });
    for (const url of ["http://rebind.test/", "http://mixed.test/", "http://meta.test/latest/meta-data/", "http://127.0.0.1/", "http://[::1]:8080/", "http://[::ffff:a9fe:a9fe]/", "http://0x7f000001/", "http://2130706433/"]) {
      await expect(safeFetch(url, { headers: {} }, { resolve: publicDns, transport }), url).rejects.toThrow(/private|not allowed/);
    }
    await expect(safeFetch("file:///etc/passwd", { headers: {} }, { resolve: publicDns, transport })).rejects.toThrow(/http/);
    await expect(safeFetch("http://user:pw@relaywire.dev/", { headers: {} }, { resolve: publicDns, transport })).rejects.toThrow(/credentials/);
  });

  it("checks every redirect hop and stops after five", async () => {
    const toMeta: PageTransport = async (req) =>
      req.url.hostname === "relaywire.dev"
        ? { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" }, body: body("") }
        : { status: 200, headers: {}, body: body("creds") };
    await expect(safeFetch("https://relaywire.dev/", { headers: {} }, { resolve: publicDns, transport: toMeta })).rejects.toThrow(/private/);

    const relative: PageTransport = async (req) =>
      req.url.pathname === "/start" ? { status: 301, headers: { location: "/end" }, body: body("") } : { status: 200, headers: {}, body: body(`at ${req.url.pathname}`) };
    const ok = await safeFetch("https://relaywire.dev/start", { headers: {} }, { resolve: publicDns, transport: relative });
    expect(ok).toMatchObject({ body: "at /end", url: "https://relaywire.dev/end", hops: 1 });

    let n = 0;
    const loop: PageTransport = async () => ({ status: 302, headers: { location: `/hop${(n += 1)}` }, body: body("") });
    await expect(safeFetch("https://relaywire.dev/", { headers: {} }, { resolve: publicDns, transport: loop })).rejects.toThrow(/5 redirects/);
    expect(n).toBe(6);
  });

  it("caps the body at 2 MB while streaming and times out after the limit", async () => {
    let chunks = 0;
    const big: PageTransport = async () => ({
      status: 200,
      headers: {},
      body: (async function* () {
        for (let i = 0; i < 100; i += 1) {
          chunks += 1;
          yield new Uint8Array(512 * 1024).fill(97);
        }
      })(),
    });
    const res = await safeFetch("https://relaywire.dev/", { headers: {} }, { resolve: publicDns, transport: big });
    expect(res.truncated).toBe(true);
    expect(res.bytes).toBe(2 * 1024 * 1024);
    expect(chunks).toBeLessThanOrEqual(5);

    const hang: PageTransport = (req) => new Promise((_resolve, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    await expect(safeFetch("https://relaywire.dev/", { headers: {} }, { resolve: publicDns, transport: hang, timeoutMs: 20 })).rejects.toThrow(/timed out after/);
  });

  it("fetch_page goes through the guard", async () => {
    const transport: PageTransport = async () => ({ status: 200, headers: { "content-type": "text/html" }, body: body("<p>hi</p>") });
    const res = (await fetchPage("https://relaywire.dev/", "GPTBot", { resolve: publicDns, transport })) as Record<string, unknown>;
    expect(res).toMatchObject({ status: 200, content_type: "text/html", body: "<p>hi</p>", truncated: false });
    await expect(fetchPage("http://rebind.test/", undefined, { resolve: publicDns, transport })).rejects.toThrow(/private/);
  });
});

describe("node transport", () => {
  let port = 0;
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "x-host": String(req.headers.host) });
    res.end(`path ${req.url}`);
  });
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("connects to the pinned address and keeps the URL's host header", async () => {
    const res = await nodeTransport({ url: new URL(`http://pinned.example:${port}/x?y=1`), address: "127.0.0.1", family: 4, headers: { "User-Agent": "t" }, signal: new AbortController().signal });
    const chunks: Uint8Array[] = [];
    for await (const c of res.body) chunks.push(c);
    expect(res.status).toBe(200);
    expect(res.headers["x-host"]).toBe(`pinned.example:${port}`);
    expect(Buffer.concat(chunks).toString()).toBe("path /x?y=1");
  });
});
