// The model's page fetch, guarded against SSRF: the host is resolved and every address
// checked (private, loopback, link-local, ULA, CGNAT, metadata, and IPv4 embedded in
// mapped, NAT64, 6to4 and Teredo IPv6), the connection is pinned to the checked address,
// redirects are followed by hand (each hop checked, at most five), the whole fetch has a
// 10 s timeout and the body is streamed with a 2 MB cap.
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

export const PAGE_TIMEOUT_MS = 10_000;
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;
export const PAGE_MAX_REDIRECTS = 5;

const V4_BLOCKED: readonly [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT (Alibaba metadata 100.100.100.200)
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local (cloud metadata 169.254.169.254)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments (Oracle metadata 192.0.0.192)
  ["192.0.2.0", 24],
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["168.63.129.16", 32], // Azure wire server / metadata
];

const V6_BLOCKED: readonly [string, number][] = [
  ["::", 128],
  ["::1", 128],
  ["100::", 64], // discard
  ["64:ff9b:1::", 48], // local-use NAT64
  ["2001:db8::", 32],
  ["fc00::", 7], // ULA (AWS metadata fd00:ec2::254)
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

const blockList = (() => {
  const list = new BlockList();
  for (const [net, prefix] of V4_BLOCKED) list.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of V6_BLOCKED) list.addSubnet(net, prefix, "ipv6");
  return list;
})();

/** Parses an IPv6 address (zone id stripped, trailing dotted quad allowed) into 16 bytes. */
export function ipv6Bytes(input: string): Uint8Array | null {
  const ip = input.split("%")[0]!;
  if (isIP(ip) !== 6) return null;
  let s = ip;
  const tail: number[] = [];
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (quad) {
    const parts = quad[1]!.split(".").map(Number);
    tail.push((parts[0]! << 8) | parts[1]!, (parts[2]! << 8) | parts[3]!);
    s = s.slice(0, -quad[1]!.length);
    if (s.endsWith(":") && !s.endsWith("::")) s = s.slice(0, -1);
  }
  const toGroups = (part: string): number[] => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  let groups: number[];
  if (s.includes("::")) {
    const [left, right] = s.split("::") as [string, string];
    const l = toGroups(left);
    const r = [...toGroups(right), ...tail];
    const missing = 8 - l.length - r.length;
    if (missing < 0) return null;
    groups = [...l, ...new Array<number>(missing).fill(0), ...r];
  } else {
    groups = [...toGroups(s), ...tail];
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    bytes[i * 2] = (g >> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

function v4(bytes: Uint8Array, at: number, xor = 0): string {
  return [0, 1, 2, 3].map((i) => (bytes[at + i]! ^ xor) & 0xff).join(".");
}

const zero = (bytes: Uint8Array, from: number, to: number): boolean => bytes.slice(from, to).every((b) => b === 0);

/** IPv4 addresses carried inside an IPv6 address: mapped, compatible, NAT64, 6to4, Teredo. */
export function embeddedV4(bytes: Uint8Array): string[] {
  if (zero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return [v4(bytes, 12)];
  if (zero(bytes, 0, 12)) return [v4(bytes, 12)];
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(bytes, 4, 12)) return [v4(bytes, 12)];
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return [v4(bytes, 2)];
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return [v4(bytes, 4), v4(bytes, 12, 0xff)];
  return [];
}

/** True for any address the model's fetch must never reach (and for anything that is not an IP). */
export function isBlockedIp(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "");
  const family = isIP(ip.split("%")[0]!);
  if (family === 4) return blockList.check(ip, "ipv4");
  if (family !== 6) return true;
  const bytes = ipv6Bytes(ip);
  if (!bytes) return true;
  const plain = ip.split("%")[0]!;
  if (blockList.check(plain, "ipv6")) return true;
  return embeddedV4(bytes).some((e) => blockList.check(e, "ipv4"));
}

export type Resolver = (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;

export const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));

export interface TransportRequest {
  url: URL;
  /** The checked address the connection must use. */
  address: string;
  family: 4 | 6;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  close?: () => void;
}

export type PageTransport = (req: TransportRequest) => Promise<TransportResponse>;

/** GET over node:http/https with DNS replaced by the pinned address; TLS still verifies the URL's host. */
export const nodeTransport: PageTransport = (req) =>
  new Promise((resolve, reject) => {
    const host = req.url.hostname.replace(/^\[|\]$/g, "");
    const request = (req.url.protocol === "https:" ? httpsRequest : httpRequest)(
      {
        protocol: req.url.protocol,
        hostname: host,
        ...(req.url.port ? { port: Number(req.url.port) } : {}),
        path: `${req.url.pathname}${req.url.search}`,
        method: "GET",
        headers: req.headers,
        agent: false,
        signal: req.signal,
        ...(isIP(host) ? {} : { servername: host }),
        lookup: ((_hostname: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (opts?.all) cb(null, [{ address: req.address, family: req.family }]);
          else cb(null, req.address, req.family);
        }) as never,
      },
      (res) => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers as IncomingHttpHeaders,
          body: res,
          close: () => res.destroy(),
        });
      },
    );
    request.on("error", reject);
    request.end();
  });

export interface SafeFetchDeps {
  resolve?: Resolver;
  transport?: PageTransport;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Extra check on every URL before it is requested, redirects included; throws to refuse. */
  allowUrl?: (url: URL) => void;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  bytes: number;
  truncated: boolean;
  hops: number;
}

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

function checkUrl(raw: string | URL): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new BlockedUrlError("only http and https URLs are fetched");
  if (url.username || url.password) throw new BlockedUrlError("URLs with credentials are not fetched");
  return url;
}

async function pin(url: URL, resolve: Resolver): Promise<{ address: string; family: 4 | 6 }> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family ? [{ address: host, family: family as 4 | 6 }] : await resolve(host);
  if (addresses.length === 0) throw new BlockedUrlError(`${host} did not resolve`);
  const bad = addresses.find((a) => isBlockedIp(a.address));
  if (bad) throw new BlockedUrlError(`${host} resolves to a private or reserved address (${bad.address}); not allowed`);
  return addresses[0]!;
}

function flatHeaders(h: TransportResponse["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  return out;
}

async function readCapped(body: AsyncIterable<Uint8Array>, max: number): Promise<{ buf: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const room = max - total;
    if (chunk.length > room) {
      chunks.push(Buffer.from(chunk.subarray(0, room)));
      total += room;
      return { buf: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(Buffer.from(chunk));
    total += chunk.length;
  }
  return { buf: Buffer.concat(chunks), truncated: false };
}

export async function safeFetch(raw: string, init: { headers: Record<string, string> }, deps: SafeFetchDeps = {}): Promise<SafeFetchResult> {
  const resolve = deps.resolve ?? systemResolver;
  const transport = deps.transport ?? nodeTransport;
  const timeoutMs = deps.timeoutMs ?? PAGE_TIMEOUT_MS;
  const maxRedirects = deps.maxRedirects ?? PAGE_MAX_REDIRECTS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`fetch timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const run = async (): Promise<SafeFetchResult> => {
    let url = checkUrl(raw);
    for (let hop = 0; ; hop += 1) {
      deps.allowUrl?.(url);
      const { address, family } = await pin(url, resolve);
      const res = await transport({ url, address, family, headers: init.headers, signal: controller.signal });
      const headers = flatHeaders(res.headers);
      if (res.status >= 300 && res.status < 400 && headers["location"]) {
        res.close?.();
        if (hop >= maxRedirects) throw new BlockedUrlError(`stopped after ${maxRedirects} redirects`);
        url = checkUrl(new URL(headers["location"], url));
        continue;
      }
      const { buf, truncated } = await readCapped(res.body, deps.maxBytes ?? PAGE_MAX_BYTES);
      if (truncated) res.close?.();
      return { url: url.toString(), status: res.status, headers, body: buf.toString("utf8"), bytes: buf.length, truncated, hops: hop };
    }
  };
  try {
    return await Promise.race([run(), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
