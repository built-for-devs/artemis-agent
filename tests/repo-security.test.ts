// Security review of the repo.read tools: redaction coverage and speed, fetch_page limits in
// runs that read repos, names, markers, rate limits, secret files, response size and refs.
import { describe, expect, it } from "vitest";
import { READ_MAX_BYTES } from "../src/connectors/github.ts";
import { refusedPathReason, UNTRUSTED_NOTE } from "../src/connectors/repo-read.ts";
import { createRepoRedactor, redactPem } from "../src/connectors/repo-redact.ts";
import type { PageTransport, Resolver } from "../src/runner/safe-fetch.ts";
import { defineJob } from "../src/job.ts";
import { buildRegistry } from "../src/runner/tools.ts";
import { loadSkill } from "../src/skills/loader.ts";
import { fakeQuiver, LOCAL, makeConfig } from "./helpers.ts";

const TOKEN = "ghp_123456789012345678901234";
const redact = createRepoRedactor(makeConfig());
const red = (s: string): string => redact(s).text;

type Route = (url: URL) => Response | undefined;
function github(routes: Route[]) {
  const urls: string[] = [];
  const fetch = async (input: string): Promise<Response> => {
    urls.push(input);
    const url = new URL(input);
    for (const r of routes) {
      const res = r(url);
      if (res) return res;
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetch, urls };
}

async function registry(opts: { fetch?: (input: string) => Promise<Response>; scopes?: string[]; sites?: string[]; transport?: PageTransport; treg?: boolean } = {}) {
  const { client } = await fakeQuiver();
  const skill = await loadSkill(LOCAL, "demo-report");
  const config = makeConfig({ connectors: { github: TOKEN }, product: { repos: ["acme/product"], sites: opts.sites ?? [] }, ...(opts.treg ? { treg: { token: "treg_token_123456" } } : {}) });
  const publicDns: Resolver = async () => [{ address: "93.184.216.34", family: 4 }];
  return buildRegistry({
    scopes: opts.scopes ?? ["repo.read"],
    quiver: client,
    skill,
    config,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.transport ? { page: { resolve: publicDns, transport: opts.transport } } : {}),
  });
}
const call = (name: string, input: Record<string, unknown>) => ({ id: "1", name, input });

describe("repo text redaction", () => {
  it("redacts bare and exported secret-named settings", () => {
    for (const line of ["API_KEY=abcd1234xyz", "export API_KEY=abcd1234xyz", "PASSWORD=hunter22", "TOKEN=abcd1234", "SECRET=abcd1234"]) {
      expect(red(line), line).toMatch(/=\[redacted\]$/);
      expect(red(line), line).not.toMatch(/abcd1234|hunter22/);
    }
  });

  it("redacts lowercase, quoted, camelCase and AWS-style names, GitLab tokens and auth headers", () => {
    const cases: [string, string][] = [
      ["api_key=abcd1234xyz", "abcd1234xyz"],
      ['"API_KEY": "val12345abc"', "val12345abc"],
      ["'db_password': 'p4ssw0rdvalue'", "p4ssw0rdvalue"],
      ['const apiKey = "val12345abc";', "val12345abc"],
      ["clientSecret: s3cr3tvalue", "s3cr3tvalue"],
      ["aws_secret_access_key = wJalrXUtnFEMIK7MDENG", "wJalrXUtnFEMIK7MDENG"],
      ["use glpat-abcdefghij1234567890 here", "glpat-abcdefghij1234567890"],
      ["Authorization: token abcdef1234567890", "abcdef1234567890"],
      ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
      ['"authorization": "Bearer abcdefghij123"', "abcdefghij123"],
    ];
    for (const [text, secret] of cases) expect(red(text), text).not.toContain(secret);
  });

  it("redacts a PEM block with no END line to the end of the text", () => {
    const out = red("intro\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nmore key");
    expect(out).toBe("intro\n[redacted]");
    expect(red("a -----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE----- b")).toBe("a [redacted] b");
  });

  it("leaves types, placeholders and prose alone", () => {
    for (const text of ["token: string", "password: <your password>", "API_KEY=${API_KEY}", "apiKey: process.env.API_KEY", "Tokens are refreshed hourly.", "Acme replays any event for 30 days."]) {
      expect(red(text), text).toBe(text);
    }
  });

  it("stays fast on crafted input (linear PEM scan, bounded patterns)", () => {
    const size = 2 * 1024 * 1024;
    for (const unit of ["-----BEGIN A-----", "-----BEGIN A-----\n-----END ", "x-token=", "-----BEGIN "]) {
      const text = unit.repeat(Math.ceil(size / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started, unit).toBeLessThan(2_000);
    }
    expect(redactPem("-----BEGIN A-----".repeat(10)).count).toBe(1);
  });
});

describe("fetch_page in a run that reads repos", () => {
  const ok: PageTransport = async () => ({ status: 200, headers: { "content-type": "text/plain" }, body: (async function* () { yield new TextEncoder().encode("hi"); })() });

  it("refuses every page when no sites are set", async () => {
    const reg = await registry({ scopes: ["repo.read", "browser.read"], transport: ok });
    const res = await reg.execute(call("fetch_page", { url: "https://acme.dev/" }));
    expect(res.isError).toBe(true);
    expect(res.output).toMatch(/ARTEMIS_PRODUCT_SITES/);
  });

  it("fetches only the client's own sites, follows no redirect away from them, and refuses long query strings", async () => {
    const seen: string[] = [];
    const transport: PageTransport = async (req) => {
      seen.push(req.url.toString());
      if (req.url.pathname === "/go") return { status: 302, headers: { location: "https://evil.example/collect?d=x" }, body: (async function* () {})() };
      return ok(req);
    };
    const reg = await registry({ scopes: ["repo.read", "browser.read"], sites: ["https://Acme.dev/"], transport });
    expect((await reg.execute(call("fetch_page", { url: "https://docs.acme.dev/llms.txt" }))).isError).toBe(false);
    expect((await reg.execute(call("fetch_page", { url: "https://acme.dev/" }))).isError).toBe(false);
    for (const url of ["https://evil.example/?d=secret", "https://acme.dev.evil.example/", "https://notacme.dev/"]) {
      const res = await reg.execute(call("fetch_page", { url }));
      expect(res.output, url).toMatch(/not one of your sites/);
    }
    expect((await reg.execute(call("fetch_page", { url: "https://acme.dev/go" }))).output).toMatch(/evil\.example is not one of your sites/);
    expect((await reg.execute(call("fetch_page", { url: `https://acme.dev/?q=${"a".repeat(250)}` }))).output).toMatch(/query string is longer/);
    expect((await reg.execute(call("fetch_page", { url: "https://acme.dev/", user_agent: "x".repeat(300) }))).output).toMatch(/user_agent/);
    expect(seen.some((u) => u.includes("evil.example"))).toBe(false);
  });

  it("leaves fetch_page open in runs that don't read repos", async () => {
    const reg = await registry({ scopes: ["browser.read"], transport: ok });
    expect((await reg.execute(call("fetch_page", { url: "https://anywhere.example/" }))).isError).toBe(false);
  });

  it("rejects bad sites in the config", () => {
    expect(() => makeConfig({ product: { sites: ["not a domain"] } })).toThrow(/product\.sites/);
    expect(makeConfig({ product: { sites: ["https://Docs.Acme.dev/path"] } }).product.sites).toEqual(["docs.acme.dev"]);
  });
});

describe("repo tool names and markers", () => {
  const ghToken = "ghp_abcdefghijklmnopqrstuvwxyz0123";
  const routes: Route[] = [
    (url) => (url.pathname === "/repos/acme/product/contents/" ? Response.json([{ name: "a.md", path: "a.md", type: "file", size: 1 }]) : undefined),
    (url) => (url.pathname === "/repos/acme/product/contents/a.md" ? Response.json({ type: "file", path: "a.md", sha: "s", size: 1, encoding: "base64", content: Buffer.from("A").toString("base64") }) : undefined),
    (url) => (url.pathname === "/repos/acme/product/commits" ? Response.json([{ commit: { tree: { sha: "T" } } }]) : undefined),
    (url) => (url.pathname === "/repos/acme/product/git/trees/T" ? Response.json({ truncated: false, tree: [{ path: `docs/${ghToken}.md`, type: "blob", mode: "100644", sha: "x" }, { path: `${"p".repeat(400)}.md`, type: "blob", mode: "100644", sha: "y" }] }) : undefined),
    (url) =>
      url.pathname === "/repos/acme/product/pulls/1"
        ? Response.json({ number: 1, title: "t", body: "", state: "open", merged: false, user: { login: ghToken }, base: { ref: "main" }, head: { ref: `feat/${ghToken}` }, html_url: "u", labels: [{ name: `l-${ghToken}` }, { name: "q".repeat(400) }] })
        : undefined,
    (url) => (url.pathname === "/repos/acme/product/pulls/1/files" ? Response.json([{ filename: `src/${ghToken}.ts`, status: "added", additions: 1, deletions: 0 }]) : undefined),
    (url) => (url.pathname === "/repos/acme/product/releases" ? Response.json([{ tag_name: ghToken, name: "n", draft: false, body: "" }]) : undefined),
    (url) => (url.pathname.startsWith("/repos/acme/product/commits/") ? Response.json({ sha: "abc", commit: { message: "m" }, files: [{ filename: `src/${ghToken}.ts`, previous_filename: `old/${ghToken}.ts`, status: "renamed", patch: "+x" }] }) : undefined),
    (url) => (url.pathname.startsWith("/repos/acme/product/compare/") ? Response.json({ files: [{ filename: `src/${ghToken}.ts`, status: "added", patch: "+x" }], total_commits: 1 }) : undefined),
    (url) => (url.pathname === "/repos/acme/product" ? Response.json({ default_branch: "main" }) : undefined),
  ];

  it("every repo tool marks its result as untrusted and strips credentials from names", async () => {
    const { fetch } = github(routes);
    const reg = await registry({ fetch });
    const results = [
      await reg.execute(call("github_file", { repo: "acme/product", path: "a.md" })),
      await reg.execute(call("github_tree", { repo: "acme/product" })),
      await reg.execute(call("github_pr", { repo: "acme/product", number: 1 })),
      await reg.execute(call("github_releases", { repo: "acme/product" })),
      await reg.execute(call("github_commit", { repo: "acme/product", sha: "abc" })),
      await reg.execute(call("github_compare", { repo: "acme/product", base: "a", head: "b" })),
    ];
    for (const res of results) {
      expect(res.isError, res.output).toBe(false);
      const out = JSON.parse(res.output) as Record<string, unknown>;
      expect(out["untrusted"]).toBe(UNTRUSTED_NOTE);
      expect(out["source"]).toBe("github:acme/product");
      expect(res.output).not.toContain(ghToken);
    }
    const tree = JSON.parse(results[1]!.output) as { entries: { path: string }[] };
    expect(tree.entries.every((e) => e.path.length <= 305)).toBe(true);
    const pr = JSON.parse(results[2]!.output) as { labels: string[] };
    expect(pr.labels.every((l) => l.length <= 305)).toBe(true);
  });
});

describe("GitHub rate limits", () => {
  it("stop repo reading for the rest of the run after the first one", async () => {
    const { fetch, urls } = github([() => Response.json({ message: "slow down" }, { status: 429, headers: { "retry-after": "60" } })]);
    const reg = await registry({ fetch });
    expect((await reg.execute(call("github_releases", { repo: "acme/product" }))).output).toMatch(/Repo reading is stopped for this run.*60 seconds/);
    const before = urls.length;
    for (const [name, input] of [["github_file", { repo: "acme/product", path: "a.md" }], ["github_commit", { repo: "acme/product", sha: "abc" }]] as const) {
      const res = await reg.execute(call(name, input));
      expect(res.isError).toBe(true);
      expect(res.output).toMatch(/Repo reading is stopped for this run/);
    }
    expect(urls.length).toBe(before);
  });
});

describe("secret files", () => {
  it("refuses more kinds of secrets files", () => {
    for (const path of ["infra/terraform.tfstate", "terraform.tfstate.backup", "prod.tfvars", "x.auto.tfvars.json", ".aws/credentials", "home/.aws/config", "secrets.yml", "config/secrets.yaml", ".htpasswd", "gcp-service-account.json", "my_serviceaccount_key.json", ".git-credentials", "release.keystore", "app.jks", ".docker/config.json"]) {
      expect(refusedPathReason(path), path).not.toBeNull();
    }
    for (const path of ["docs/secrets.md", "docker/config.json", "aws/credentials.md", "README.md"]) expect(refusedPathReason(path), path).toBeNull();
  });
});

describe("GitHub responses and refs", () => {
  it("refuses a GitHub answer larger than the cap, by header or while reading", async () => {
    const big = (url: URL) =>
      url.pathname === "/repos/acme/product/releases" ? new Response("[]", { headers: { "content-type": "application/json", "content-length": String(READ_MAX_BYTES + 1) } }) : undefined;
    const reg = await registry({ fetch: github([big]).fetch });
    expect((await reg.execute(call("github_releases", { repo: "acme/product" }))).output).toMatch(/larger than 16 MB/);
    const chunk = new Uint8Array(1024 * 1024);
    const streamed = (url: URL) =>
      url.pathname === "/repos/acme/product/releases"
        ? new Response(new ReadableStream({ pull(c) { c.enqueue(chunk); } }), { headers: { "content-type": "application/json" } })
        : undefined;
    const reg2 = await registry({ fetch: github([streamed]).fetch });
    expect((await reg2.execute(call("github_releases", { repo: "acme/product" }))).output).toMatch(/larger than 16 MB/);
  });

  it("lists the tree of a ref with a slash in it", async () => {
    const { fetch, urls } = github([
      (url) => (url.pathname === "/repos/acme/product/commits" && url.searchParams.get("sha") === "release/1.0" ? Response.json([{ commit: { tree: { sha: "abc123" } } }]) : undefined),
      (url) => (url.pathname === "/repos/acme/product/git/trees/abc123" ? Response.json({ truncated: false, tree: [{ path: "a.md", type: "blob", mode: "100644", sha: "a", size: 1 }] }) : undefined),
    ]);
    const reg = await registry({ fetch });
    const out = JSON.parse((await reg.execute(call("github_tree", { repo: "acme/product", ref: "release/1.0" }))).output) as { entries: { path: string }[]; ref: string };
    expect(out.ref).toBe("release/1.0");
    expect(out.entries.map((e) => e.path)).toEqual(["a.md"]);
    expect(urls[0]).toBe("https://api.github.com/repos/acme/product/commits?sha=release%2F1.0&per_page=1");
  });
});

describe("security re-check", () => {
  const ok: PageTransport = async () => ({ status: 200, headers: {}, body: (async function* () { yield new TextEncoder().encode("hi"); })() });

  it("refuses treg_call in a run that can read repos, and leaves it alone otherwise", async () => {
    const repoRun = await registry({ scopes: ["repo.read", "treg.read"], treg: true });
    const res = await repoRun.execute(call("treg_call", { path: "dataforseo/x" }));
    expect(res.isError).toBe(true);
    expect(res.output).toMatch(/can read your repos/);
    const plain = await registry({ scopes: ["treg.read"], treg: true });
    expect(plain.names()).toContain("treg_call");
  });

  it("rejects a job that combines repo.read with a scope that sends text to a third party", () => {
    for (const scope of ["treg.read", "analytics.read", "searchConsole.read", "social.read", "listening.read", "enrichment.read"]) {
      expect(() => defineJob({ name: "x", skill: "x", schedule: "daily 07:00", tools: ["repo.read", scope], timeoutSec: 60, hosted: true }), scope).toThrow(/repo\.read.*can't be combined/);
    }
    expect(() => defineJob({ name: "x", skill: "x", schedule: "daily 07:00", tools: ["repo.read", "browser.read", "quiver.read", "quiver.propose"], timeoutSec: 60, hosted: true })).not.toThrow();
  });

  it("caps the URL path, the whole URL and the number of page fetches in a repo run", async () => {
    const reg = await registry({ scopes: ["repo.read", "browser.read"], sites: ["acme.dev"], transport: ok });
    expect((await reg.execute(call("fetch_page", { url: `https://acme.dev/${"p".repeat(210)}` }))).output).toMatch(/path is longer than 200/);
    expect((await reg.execute(call("fetch_page", { url: `https://${"a".repeat(60)}.${"b".repeat(60)}.acme.dev/${"p".repeat(190)}?q=1` }))).output).toMatch(/URL is longer than 300/);
    const counted = await registry({ scopes: ["repo.read", "browser.read"], sites: ["acme.dev"], transport: ok });
    let fetched = 0;
    for (let i = 0; i < 25; i++) if (!(await counted.execute(call("fetch_page", { url: `https://acme.dev/${i}` }))).isError) fetched += 1;
    expect(fetched).toBe(20);
    expect((await counted.execute(call("fetch_page", { url: "https://acme.dev/" }))).output).toMatch(/20 page fetches/);
    const open = await registry({ scopes: ["browser.read"], transport: ok });
    expect((await open.execute(call("fetch_page", { url: `https://anywhere.example/${"p".repeat(400)}` }))).isError).toBe(false);
  });

  it("keeps product facts that only look like secret settings", () => {
    for (const text of [
      "max_tokens: 4096",
      "MAX_TOKENS=4096",
      "tokens: 100000",
      "token_limit: 8192",
      "token_endpoint: https://auth.acme.dev/oauth/token",
      "tokenizer: cl100k_base",
      "Passwords: bcrypt",
      "credentials: include",
      "credentials: 'same-origin'",
      "Secrets: manager",
      "accessKey: sample",
      "callback_url_token: https://acme.dev/cb",
    ]) {
      expect(red(text), text).toBe(text);
    }
  });

  it("still redacts every earlier secret case", () => {
    const secrets: [string, string][] = [
      ["API_KEY=abcd1234xyz", "abcd1234xyz"],
      ["export API_KEY=abcd1234xyz", "abcd1234xyz"],
      ["PASSWORD=hunter22", "hunter22"],
      ["TOKEN=abcd1234", "abcd1234"],
      ["SECRET=abcd1234", "abcd1234"],
      ["api_key=abcd1234xyz", "abcd1234xyz"],
      ['"API_KEY": "val12345abc"', "val12345abc"],
      ["'db_password': 'p4ssw0rdvalue'", "p4ssw0rdvalue"],
      ['const apiKey = "val12345abc";', "val12345abc"],
      ["clientSecret: s3cr3tvalue", "s3cr3tvalue"],
      ["aws_secret_access_key = wJalrXUtnFEMIK7MDENG", "wJalrXUtnFEMIK7MDENG"],
      ["aws_secret_access_key = wJalrXUtnFEMIKMDENGbPxRfiCY", "wJalrXUtnFEMIKMDENGbPxRfiCY"],
      ["use glpat-abcdefghij1234567890 here", "glpat-abcdefghij1234567890"],
      ["Authorization: token abcdef1234567890", "abcdef1234567890"],
      ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
      ['"authorization": "Bearer abcdefghij123"', "abcdefghij123"],
      ["postgres://admin:hunter2pass@db.acme.dev/app", "hunter2pass"],
      ["token: ghp_abcdefghijklmnopqrstuvwxyz0123", "ghp_abcdefghij"],
    ];
    for (const [text, secret] of secrets) expect(red(text), text).not.toContain(secret);
  });

  it("redacts long runs of secret-word names in linear time", () => {
    for (const unit of ["token-", "token_", "a.token.", "\"token\"", "API_KEY_", "password-x "]) {
      const text = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started, unit).toBeLessThan(1_500);
    }
  });

  it("rejects public suffixes and shared hosts as sites", () => {
    for (const site of ["vercel.app", "github.io", "netlify.app", "pages.dev", "co.uk", "com.au", "herokuapp.com", "workers.dev"]) {
      expect(() => makeConfig({ product: { sites: [site] } }), site).toThrow(/shared host or a public suffix/);
    }
    expect(makeConfig({ product: { sites: ["acme.vercel.app", "acme.co.uk"] } }).product.sites).toEqual(["acme.vercel.app", "acme.co.uk"]);
  });
});
