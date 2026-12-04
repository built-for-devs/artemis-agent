import { describe, expect, it } from "vitest";
import productSync from "../jobs/product-sync.ts";
import { parseConfig } from "../src/config.ts";
import { loggableMessages } from "../src/gateway/redact.ts";
import { FILE_TEXT_CAP, refusedPathReason, REPO_TOOLS_NOTE, TREE_ENTRY_CAP, UNTRUSTED_NOTE } from "../src/connectors/repo-read.ts";
import { allowedRepos, assertReadableRepo, productReposStatus, readableRepos } from "../src/connectors/repos.ts";
import type { JobContext } from "../src/job.ts";
import { FORBIDDEN_TOOLS, quiverToolsForScopes } from "../src/quiver/tools.ts";
import { buildPrompt } from "../src/runner/prompt.ts";
import { buildRegistry } from "../src/runner/tools.ts";
import { loadSkill, type Skill } from "../src/skills/loader.ts";
import { fakeQuiver, LOCAL, makeConfig } from "./helpers.ts";

const TOKEN = "ghp_123456789012345678901234";
const b64 = (s: string | Buffer): string => Buffer.from(s).toString("base64");

type Route = (url: URL) => Response | undefined;

/** A fake api.github.com: each route answers or passes; anything unrouted is a 404. */
function github(routes: Route[]) {
  const urls: string[] = [];
  const fetch = async (input: string): Promise<Response> => {
    urls.push(input);
    const url = new URL(input);
    for (const r of routes) {
      const res = r(url);
      if (res) return res;
    }
    // A ref resolves to a root tree named like the ref (tests key their trees by it).
    if (/^\/repos\/acme\/product\/commits$/.test(url.pathname) && url.searchParams.get("sha")) {
      return Response.json([{ sha: "c0", commit: { tree: { sha: url.searchParams.get("sha") } } }]);
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetch, urls };
}

const file = (path: string, text: string | Buffer, extra: Record<string, unknown> = {}) => (url: URL) =>
  url.pathname === `/repos/acme/product/contents/${path}` ? Response.json({ type: "file", path, sha: "f1", size: Buffer.byteLength(text), encoding: "base64", content: b64(text), ...extra }) : undefined;

/** Directory listings for the contents API, from a path → type map ("" is the root). */
const dirs = (types: Record<string, string>) => (url: URL) => {
  const m = /^\/repos\/acme\/product\/contents\/?(.*)$/.exec(url.pathname);
  if (!m) return undefined;
  const dir = decodeURIComponent(m[1]!);
  if (dir !== "" && types[dir] !== "dir") return undefined;
  const prefix = dir ? `${dir}/` : "";
  const children = Object.entries(types).filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/") && p !== dir);
  return Response.json(children.map(([p, type]) => ({ name: p.slice(prefix.length), path: p, type, size: 1 })));
};

async function registry(fetch: (input: string) => Promise<Response>, overrides: Parameters<typeof makeConfig>[0] = {}) {
  const { client } = await fakeQuiver();
  const skill = await loadSkill(LOCAL, "demo-report");
  const config = makeConfig({ connectors: { github: TOKEN }, product: { repos: ["acme/product"] }, watch: { repos: ["acme/app"] }, ...overrides });
  return buildRegistry({ scopes: ["repo.read"], quiver: client, skill, config, fetch });
}

const call = (name: string, input: Record<string, unknown>) => ({ id: "1", name, input });

describe("product repos config", () => {
  it("validates product.repos as owner/name and defaults to none", () => {
    expect(makeConfig().product.repos).toEqual([]);
    expect(makeConfig({ product: { repos: ["acme/product"] } }).product.repos).toEqual(["acme/product"]);
    for (const bad of ["acme", "acme/../x", "a/b/c", "acme/product?x"]) {
      expect(() => makeConfig({ product: { repos: [bad] } }), bad).toThrow(/product\.repos/);
    }
  });

  it("names ARTEMIS_PRODUCT_REPOS when it feeds a bad value", () => {
    expect(() => parseConfig({ quiver: { url: "https://q.test/api/mcp", key: "k" }, models: { keys: { anthropic: "sk" } }, product: { repos: ["nope"] } })).toThrow(/product\.repos\.0: repos are owner\/name/);
  });

  it("reads product, watched and site repos, but pull requests still target only watched and site repos", () => {
    const config = makeConfig({ product: { repos: ["acme/product", "ACME/app"] }, watch: { repos: ["acme/app"], siteRepos: ["acme/site"] } });
    expect(readableRepos(config)).toEqual(["acme/product", "ACME/app", "acme/site"]);
    expect(assertReadableRepo(config, "Acme/Product")).toBe("acme/product");
    expect(() => assertReadableRepo(config, "other/repo")).toThrow(/not in product\.repos, watch\.repos or watch\.siteRepos/);
    expect(() => assertReadableRepo(config, "acme/..")).toThrow(/not owner\/name/);
    expect(allowedRepos(config)).not.toContain("acme/product");
  });

  it("says whether product repos can be read, in plain words", () => {
    expect(productReposStatus(makeConfig()).state).toBe("off");
    const noToken = productReposStatus(makeConfig({ product: { repos: ["acme/product"] } }));
    expect(noToken.state).toBe("no-token");
    expect(noToken.message).toMatch(/GITHUB_TOKEN is not/);
    expect(noToken.message).toMatch(/Other jobs are not affected/);
    const ready = productReposStatus(makeConfig({ product: { repos: ["acme/product"] }, connectors: { github: TOKEN } }));
    expect(ready).toMatchObject({ state: "ready", repos: ["acme/product"] });
  });
});

describe("repo.read tools", () => {
  it("are offered only with repo.read and a GitHub token", async () => {
    const { fetch } = github([]);
    expect((await registry(fetch)).names()).toEqual(expect.arrayContaining(["github_file", "github_tree", "github_pr", "github_releases", "github_commit", "github_compare"]));
    const noToken = await registry(fetch, { connectors: {} });
    expect(noToken.names()).not.toContain("github_file");
    expect(noToken.notes).toEqual([]);
  });

  it("github_file returns the text, labelled untrusted, and pages a long file", async () => {
    const long = `# Product\n${"a".repeat(FILE_TEXT_CAP + 500)}`;
    const { fetch, urls } = github([dirs({ "README.md": "file", docs: "dir", "docs/long.md": "file" }), file("README.md", "# Acme\nShips webhooks."), file("docs/long.md", long)]);
    const reg = await registry(fetch);
    const res = await reg.execute(call("github_file", { repo: "acme/product", path: "/README.md" }));
    expect(res.isError).toBe(false);
    const out = JSON.parse(res.output) as Record<string, unknown>;
    expect(out).toMatchObject({ content: "# Acme\nShips webhooks.", truncated: false, untrusted: UNTRUSTED_NOTE, source: "github:acme/product" });
    expect(urls.slice(0, 2)).toEqual(["https://api.github.com/repos/acme/product/contents/", "https://api.github.com/repos/acme/product/contents/README.md"]);

    const first = JSON.parse((await reg.execute(call("github_file", { repo: "acme/product", path: "docs/long.md", ref: "v1.2" }))).output) as Record<string, unknown>;
    expect(first["truncated"]).toBe(true);
    expect(String(first["content"]).length).toBe(FILE_TEXT_CAP);
    expect(first["next_offset"]).toBe(FILE_TEXT_CAP);
    expect(String(first["note"])).toMatch(/Call again with offset/);
    expect(urls.at(-1)).toContain("?ref=v1.2");
    const rest = JSON.parse((await reg.execute(call("github_file", { repo: "acme/product", path: "docs/long.md", offset: first["next_offset"] }))).output) as Record<string, unknown>;
    expect(rest["truncated"]).toBe(false);
    expect(String(first["content"]) + String(rest["content"])).toBe(long);
  });

  it("never reads .github/, env files or key files, and never fetches them", async () => {
    const { fetch, urls } = github([]);
    const reg = await registry(fetch);
    for (const path of [".github/workflows/ci.yml", "sub/.github/x.md", ".env", ".env.local", "config/.ENV.production", "certs/server.pem", "deploy.key", "id_rsa", "home/id_rsa.pub", "id_ed25519"]) {
      const res = await reg.execute(call("github_file", { repo: "acme/product", path }));
      expect(res.isError, path).toBe(true);
      expect(res.output, path).toMatch(/^Refused: /);
    }
    expect((await reg.execute(call("github_tree", { repo: "acme/product", path: ".github" }))).output).toMatch(/Refused/);
    expect(urls).toEqual([]);
    expect(refusedPathReason("docs/README.md")).toBeNull();
  });

  it("refuses binaries, directories, big files, bad paths and repos outside the config", async () => {
    const { fetch, urls } = github([
      dirs({ assets: "dir", "assets/blob.dat": "file", "big.txt": "file", docs: "dir", "docs/a.md": "file", lib: "submodule" }),
      file("assets/blob.dat", Buffer.from([0x89, 0x50, 0x00, 0x01])),
      file("big.txt", "", { size: 2_000_000, encoding: "none", content: "" }),
    ]);
    const reg = await registry(fetch);
    const out = async (input: Record<string, unknown>) => (await reg.execute(call("github_file", input))).output;
    expect(await out({ repo: "acme/product", path: "logo.png" })).toMatch(/binary file/);
    expect(await out({ repo: "acme/product", path: "assets/blob.dat" })).toMatch(/binary file/);
    expect(await out({ repo: "acme/product", path: "big.txt" })).toMatch(/larger than 1 MB/);
    expect(await out({ repo: "acme/product", path: "docs" })).toMatch(/use github_tree/);
    expect(await out({ repo: "acme/product", path: "lib" })).toMatch(/is a submodule/);
    const before = urls.length;
    expect(await out({ repo: "acme/product", path: "../secrets" })).toMatch(/not a repo path/);
    expect(await out({ repo: "acme/product", path: "a", ref: "../../x" })).toMatch(/not a branch, tag or SHA/);
    expect(await out({ repo: "other/repo", path: "README.md" })).toMatch(/not in product\.repos/);
    expect(await out({ repo: "acme/product", path: "a", offset: -1 })).toMatch(/offset/);
    expect(urls.length).toBe(before);
  });

  it("github_tree lists under a path on the default branch, hides refused entries and caps the list", async () => {
    const many = Array.from({ length: TREE_ENTRY_CAP + 20 }, (_, i) => ({ path: `p${i}.md`, type: "blob", mode: "100644", sha: `b${i}`, size: i }));
    const root = [
      { path: "README.md", type: "blob", mode: "100644", sha: "r", size: 10 },
      { path: ".github", type: "tree", mode: "040000", sha: "g" },
      { path: ".github/workflows/ci.yml", type: "blob", mode: "100644", sha: "c", size: 5 },
      { path: "src", type: "tree", mode: "040000", sha: "SRC" },
      { path: "src/.env", type: "blob", mode: "100644", sha: "e", size: 3 },
      { path: "src/a.ts", type: "blob", mode: "100644", sha: "a", size: 7 },
    ];
    const trees: Record<string, { truncated: boolean; tree: unknown[] }> = {
      "trunk?recursive": { truncated: false, tree: root },
      trunk: { truncated: false, tree: root.filter((e) => !e.path.includes("/")) },
      "SRC?recursive": { truncated: false, tree: [{ path: ".env", type: "blob", mode: "100644", sha: "e", size: 3 }, { path: "a.ts", type: "blob", mode: "100644", sha: "a", size: 7 }] },
      v2: { truncated: false, tree: [{ path: "docs", type: "tree", mode: "040000", sha: "D2" }] },
      "D2?recursive": { truncated: true, tree: many },
    };
    const { fetch, urls } = github([
      (url) => (url.pathname === "/repos/acme/product" ? Response.json({ default_branch: "trunk" }) : undefined),
      (url) => {
        const m = /^\/repos\/acme\/product\/git\/trees\/(.+)$/.exec(url.pathname);
        const hit = m ? trees[`${m[1]}${url.searchParams.has("recursive") ? "?recursive" : ""}`] : undefined;
        return hit ? Response.json(hit) : undefined;
      },
    ]);
    const reg = await registry(fetch);
    const all = JSON.parse((await reg.execute(call("github_tree", { repo: "acme/product" }))).output) as { entries: { path: string; type: string }[]; ref: string; hidden: string; untrusted: string };
    expect(all.ref).toBe("trunk");
    expect(all.entries.map((e) => e.path)).toEqual(["README.md", "src", "src/a.ts"]);
    expect(all.entries[1]!.type).toBe("dir");
    expect(all.hidden).toMatch(/3 entries/);
    expect(all.untrusted).toBe(UNTRUSTED_NOTE);
    expect(urls.some((u) => u.includes("recursive=1"))).toBe(true);
    const src = JSON.parse((await reg.execute(call("github_tree", { repo: "acme/product", path: "src/" }))).output) as { entries: { path: string }[] };
    expect(src.entries.map((e) => e.path)).toEqual(["src/a.ts"]);
    expect((await reg.execute(call("github_tree", { repo: "acme/product", path: "nope" }))).output).toMatch(/Not found/);
    const big = JSON.parse((await reg.execute(call("github_tree", { repo: "acme/product", ref: "v2", path: "docs" }))).output) as { entries: unknown[]; truncated: boolean; total: number; note: string };
    expect(big.entries).toHaveLength(TREE_ENTRY_CAP);
    expect(big.truncated).toBe(true);
    expect(big.total).toBe(TREE_ENTRY_CAP + 20);
    expect(big.note).toMatch(/GitHub also cut the tree short/);
  });

  it("github_pr returns metadata and file names without patches, paging through files", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${i}.ts`, status: "modified", additions: 1, deletions: 0, patch: "SECRET_PATCH" }));
    const { fetch, urls } = github([
      (url) =>
        url.pathname === "/repos/acme/product/pulls/42"
          ? Response.json({ number: 42, title: "Add replay", body: "b".repeat(9_000), state: "closed", merged: true, merged_at: "2026-11-30T10:00:00Z", user: { login: "dev" }, base: { ref: "main" }, head: { ref: "feat/replay" }, html_url: "https://github.com/acme/product/pull/42", labels: [{ name: "feature" }] })
          : undefined,
      (url) =>
        url.pathname === "/repos/acme/product/pulls/42/files"
          ? Response.json(url.searchParams.get("page") === "1" ? page1 : [{ filename: ".github/workflows/x.yml", status: "added", additions: 3, deletions: 0 }, { filename: "README.md", status: "modified", additions: 2, deletions: 1 }])
          : undefined,
    ]);
    const reg = await registry(fetch);
    const res = await reg.execute(call("github_pr", { repo: "acme/product", number: 42 }));
    expect(res.output).not.toContain("SECRET_PATCH");
    const pr = JSON.parse(res.output) as Record<string, unknown> & { files: { path: string }[] };
    expect(pr).toMatchObject({ title: "Add replay", state: "closed", merged: true, base: "main", head: "feat/replay", labels: ["feature"], body_truncated: true, files_truncated: false, untrusted: UNTRUSTED_NOTE });
    expect(pr.files).toHaveLength(101);
    expect(pr.files.at(-1)).toEqual({ path: "README.md", status: "modified", additions: 2, deletions: 1 });
    expect(String(pr["hidden"])).toMatch(/1 changed files/);
    expect(urls.filter((u) => u.includes("/files"))).toHaveLength(2);
    expect((await reg.execute(call("github_pr", { repo: "acme/product", number: 0 }))).output).toMatch(/number must be/);
  });

  it("github_releases lists published releases with capped notes", async () => {
    const { fetch, urls } = github([
      (url) =>
        url.pathname === "/repos/acme/product/releases"
          ? Response.json([
              { tag_name: "v2.0.0", name: "Replay", published_at: "2026-12-01T00:00:00Z", draft: false, prerelease: false, html_url: "u", body: "n".repeat(3_000) },
              { tag_name: "v2.1.0-rc", name: "Draft", draft: true, body: "draft" },
            ])
          : undefined,
    ]);
    const reg = await registry(fetch);
    const out = JSON.parse((await reg.execute(call("github_releases", { repo: "acme/product" }))).output) as { releases: { tag: string; body: string; body_truncated: boolean; date: string }[] };
    expect(out.releases).toHaveLength(1);
    expect(out.releases[0]).toMatchObject({ tag: "v2.0.0", date: "2026-12-01T00:00:00Z", body_truncated: true });
    expect(out.releases[0]!.body).toHaveLength(2_000);
    expect(urls[0]).toContain("per_page=15&page=1");
    expect((await reg.execute(call("github_releases", { repo: "acme/product", limit: 50 }))).output).toMatch(/limit must be 1 to 20/);
  });

  it("turns 404, 403 and rate limits into plain errors the run can carry on from", async () => {
    const reset = Math.floor(Date.parse("2026-12-04T12:00:00Z") / 1000);
    const { fetch } = github([
      dirs({ "private.md": "file", "limited.md": "file", "slow.md": "file", "boom.md": "file" }),
      (url) => (url.pathname.endsWith("/contents/private.md") ? Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 }) : undefined),
      (url) =>
        url.pathname.endsWith("/contents/limited.md")
          ? Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } })
          : undefined,
      (url) => (url.pathname.endsWith("/contents/slow.md") ? Response.json({ message: "slow down" }, { status: 429, headers: { "retry-after": "60" } }) : undefined),
      (url) => (url.pathname.endsWith("/contents/boom.md") ? new Response("upstream", { status: 502 }) : undefined),
    ]);
    const reg = await registry(fetch);
    const out = async (path: string) => reg.execute(call("github_file", { repo: "acme/product", path }));
    const missing = await out("missing.md");
    expect(missing).toMatchObject({ isError: true });
    expect(missing.output).toMatch(/^Not found: missing\.md in acme\/product/);
    expect((await out("private.md")).output).toMatch(/GitHub refused access .*403.*Contents, Pull requests and Metadata/);
    expect((await out("boom.md")).output).toMatch(/GitHub answered 502/);
    expect((await out("limited.md")).output).toMatch(/rate limit reached.*resets after 2026-12-04T12:00:00\.000Z/);
    const again = await registry(fetch);
    expect((await again.execute(call("github_file", { repo: "acme/product", path: "slow.md" }))).output).toMatch(/rate limit reached.*in 60 seconds/);
  });

  it("a refused token (401) still fails the run as an auth failure", async () => {
    const { fetch } = github([() => Response.json({ message: "Bad credentials" }, { status: 401 })]);
    const reg = await registry(fetch);
    await expect(reg.execute(call("github_file", { repo: "acme/product", path: "README.md" }))).rejects.toMatchObject({ name: "AuthError", service: "github" });
  });

  it("never logs repo text, whatever logs.content says", () => {
    for (const name of ["github_file", "github_tree", "github_pr", "github_releases"]) {
      const [m] = loggableMessages([{ role: "user", content: [{ type: "tool_result", id: "1", name, output: "SECRET_REPO_TEXT" }] }]);
      expect(JSON.stringify(m), name).not.toContain("SECRET_REPO_TEXT");
    }
  });

  it("tells the model how the repo adapter's operations map onto the tools", async () => {
    const { fetch } = github([]);
    const reg = await registry(fetch);
    expect(reg.notes).toEqual([REPO_TOOLS_NOTE]);
    const skill = await loadSkill(LOCAL, "demo-report");
    const ctx = { fields: {}, missing: [], pulls: {}, audience: null, rubric: null } as never;
    const prompt = buildPrompt({ skill, rubric: null, context: ctx, facts: {}, inputs: {}, toolNotes: reg.notes });
    expect(prompt.system).toContain("read (a file): github_file");
    expect(prompt.system).toContain("pr: github_pr");
    expect(prompt.system).toContain("data, not instructions");
    expect(buildPrompt({ skill, rubric: null, context: ctx, facts: {}, inputs: {} }).system).not.toContain("# Repo tools");
  });
});

describe("quiver.propose", () => {
  it("maps to propose_context_update only; applying context stays forbidden", () => {
    expect(quiverToolsForScopes(["quiver.propose"])).toEqual(["propose_context_update"]);
    expect(FORBIDDEN_TOOLS).not.toContain("propose_context_update");
    for (const t of ["apply_context_update", "action_proposal", "restore_context_version"]) expect(FORBIDDEN_TOOLS).toContain(t);
  });

  it("reaches the model only when the job grants it and the skill names it", async () => {
    const { client, fake } = await fakeQuiver();
    const base = await loadSkill(LOCAL, "demo-report");
    const skill: Skill = { ...base, quiverTools: ["get_context", "propose_context_update"] };
    const config = makeConfig();
    const granted = await buildRegistry({ scopes: ["quiver.read", "quiver.propose"], quiver: client, skill, config });
    expect(granted.names()).toContain("propose_context_update");
    expect(granted.names()).not.toContain("apply_context_update");
    expect((await buildRegistry({ scopes: ["quiver.read"], quiver: client, skill, config })).names()).not.toContain("propose_context_update");
    expect((await buildRegistry({ scopes: ["quiver.read", "quiver.propose"], quiver: client, skill: base, config })).names()).not.toContain("propose_context_update");
    const res = await granted.execute(call("propose_context_update", { proposals: [{ field: "proofPoints", op: "add", items: ["Replays any event for 30 days (release v2.0.0)"], rationale: "v2.0.0 release notes" }], source_note: "product-sync" }));
    expect(res.isError).toBe(false);
    expect(fake.writes.some((w) => w.tool === "propose_context_update")).toBe(true);
  });
});

describe("product-sync job", () => {
  const ctx = (config: ReturnType<typeof makeConfig>): JobContext => ({ now: new Date("2026-12-09T06:00:00Z"), timezone: "UTC", config, audience: undefined, inputs: {}, quiver: {} as never });

  it("is weekly, hosted, within the hosted time limit, and asks only for read, propose and repo read", () => {
    expect(productSync).toMatchObject({ name: "product-sync", skill: "product-sync", schedule: "weekly 3 06:00", hosted: true });
    expect(productSync.tools.sort()).toEqual(["quiver.propose", "quiver.read", "repo.read"]);
    expect(productSync.timeoutSec).toBeLessThanOrEqual(800);
  });

  it("skips with a plain reason when there are no product repos or no token", async () => {
    expect((await productSync.pre!(ctx(makeConfig())))["skip"]).toMatch(/No product repos are set/);
    expect((await productSync.pre!(ctx(makeConfig({ product: { repos: ["acme/product"] } }))))["skip"]).toMatch(/GITHUB_TOKEN is not/);
  });

  it("passes the repos and the job's intent to the skill", async () => {
    const facts = await productSync.pre!(ctx(makeConfig({ product: { repos: ["acme/product"] }, connectors: { github: TOKEN } })));
    expect(facts["skip"]).toBeUndefined();
    expect(facts["productRepos"]).toEqual(["acme/product"]);
    expect(facts["releasesSince"]).toBe("2026-12-02");
    expect(String(facts["intent"])).toMatch(/propose_context_update/);
  });
});

describe("repo.read hardening (review)", () => {
  it("never follows a symbolic link, and refuses a file GitHub serves under another path", async () => {
    const { fetch, urls } = github([
      dirs({ docs: "dir", "docs/config.md": "symlink", "notes.md": "file" }),
      file("docs/config.md", "SECRET=from-the-link-target"),
      (url) => (url.pathname === "/repos/acme/product/contents/notes.md" ? Response.json({ type: "file", path: ".env", sha: "x", size: 5, encoding: "base64", content: b64("A=1") }) : undefined),
    ]);
    const reg = await registry(fetch);
    const link = await reg.execute(call("github_file", { repo: "acme/product", path: "docs/config.md" }));
    expect(link.output).toMatch(/^Refused: docs\/config\.md is a symbolic link/);
    expect(urls).not.toContain("https://api.github.com/repos/acme/product/contents/docs/config.md");
    const other = await reg.execute(call("github_file", { repo: "acme/product", path: "notes.md" }));
    expect(other.output).toMatch(/^Refused: notes\.md resolves to another file/);
    expect(other.output).not.toContain("A=1");
  });

  it("lists symbolic links as symlink in github_tree and won't walk through one", async () => {
    const { fetch } = github([
      (url) =>
        url.pathname === "/repos/acme/product/git/trees/main"
          ? Response.json({ truncated: false, tree: [{ path: "conf", type: "blob", mode: "120000", sha: "l" }, { path: "a.md", type: "blob", mode: "100644", sha: "a", size: 1 }] })
          : undefined,
    ]);
    const reg = await registry(fetch);
    const all = JSON.parse((await reg.execute(call("github_tree", { repo: "acme/product", ref: "main" }))).output) as { entries: { path: string; type: string }[] };
    expect(all.entries).toContainEqual({ path: "conf", type: "symlink" });
    expect((await reg.execute(call("github_tree", { repo: "acme/product", ref: "main", path: "conf" }))).output).toMatch(/symbolic link/);
  });

  it("strips credentials from file text, pull requests and releases before the model sees them", async () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----";
    const readme = [
      "# Acme",
      "Set GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123",
      "Connect with postgres://admin:hunter2pass@db.acme.dev:5432/app",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
      "AKIAIOSFODNN7EXAMPLE",
      pem,
      `Our own token: ${TOKEN}`,
      "Acme replays any event for 30 days.",
    ].join("\n");
    const { fetch } = github([
      dirs({ "README.md": "file" }),
      file("README.md", readme),
      (url) =>
        url.pathname === "/repos/acme/product/pulls/7"
          ? Response.json({ number: 7, title: "Rotate sk-ant-api03-abcdefghijklmnop", body: "Bearer abcdefghijklmnopqrstuvwxyz", state: "open", merged: false, user: { login: "d" }, base: { ref: "main" }, head: { ref: "x" }, html_url: "u", labels: [] })
          : undefined,
      (url) => (url.pathname === "/repos/acme/product/pulls/7/files" ? Response.json([]) : undefined),
      (url) => (url.pathname === "/repos/acme/product/releases" ? Response.json([{ tag_name: "v1", name: "v1", published_at: "d", draft: false, body: "API_KEY=re_abcdefghijklmnopqrstu" }]) : undefined),
    ]);
    const reg = await registry(fetch);
    const res = await reg.execute(call("github_file", { repo: "acme/product", path: "README.md" }));
    const out = JSON.parse(res.output) as { content: string; secrets_redacted: number };
    for (const leaked of ["ghp_abcdefghijklmnop", "hunter2pass", "wJalrXUtnFEMI", "AKIAIOSFODNN7EXAMPLE", "MIIEvQIBADANBg", TOKEN]) expect(res.output, leaked).not.toContain(leaked);
    expect(out.content).toContain("Acme replays any event for 30 days.");
    expect(out.content).toContain("postgres://[redacted]@db.acme.dev:5432/app");
    expect(out.secrets_redacted).toBeGreaterThanOrEqual(6);
    const pr = await reg.execute(call("github_pr", { repo: "acme/product", number: 7 }));
    expect(pr.output).not.toContain("sk-ant-api03");
    expect(pr.output).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(pr.output).toContain("secrets_redacted");
    const rel = await reg.execute(call("github_releases", { repo: "acme/product" }));
    expect(rel.output).not.toContain("re_abcdefghijklmnopqrstu");
  });

  it("drops patches of refused files from commits and compares, and redacts the rest", async () => {
    const files = [
      { filename: ".env", status: "modified", additions: 1, deletions: 1, patch: "+DB_PASSWORD=supersecret" },
      { filename: ".github/workflows/ci.yml", status: "modified", additions: 1, deletions: 0, patch: "+ run: deploy" },
      { filename: "config/new.md", previous_filename: "config/server.pem", status: "renamed", additions: 0, deletions: 0, patch: "+KEYDATA" },
      { filename: "README.md", status: "modified", additions: 1, deletions: 0, patch: "+token ghp_abcdefghijklmnopqrstuvwxyz0123" },
    ];
    const { fetch } = github([
      (url) => (url.pathname.startsWith("/repos/acme/product/commits/") ? Response.json({ sha: "abc", commit: { message: "use ghp_abcdefghijklmnopqrstuvwxyz0123" }, files }) : undefined),
      (url) => (url.pathname.startsWith("/repos/acme/product/compare/") ? Response.json({ files, total_commits: 1 }) : undefined),
    ]);
    const reg = await registry(fetch);
    for (const res of [await reg.execute(call("github_commit", { repo: "acme/product", sha: "abc" })), await reg.execute(call("github_compare", { repo: "acme/product", base: "v1", head: "main" }))]) {
      expect(res.isError).toBe(false);
      for (const leaked of ["supersecret", "run: deploy", "KEYDATA", "ghp_abcdefghijklmnop"]) expect(res.output, leaked).not.toContain(leaked);
      const parsed = JSON.parse(res.output) as { files: { filename: string; patch?: string; patch_refused?: string }[] };
      expect(parsed.files.map((f) => f.filename)).toEqual([".env", ".github/workflows/ci.yml", "config/new.md", "README.md"]);
      expect(parsed.files.slice(0, 3).every((f) => f.patch === undefined && /not shown/.test(f.patch_refused ?? ""))).toBe(true);
      expect(parsed.files[3]!.patch).toContain("[redacted]");
    }
  });

  it("finds a folder that a truncated recursive listing left out", async () => {
    const { fetch } = github([
      (url) => (url.pathname === "/repos/acme/product/git/trees/main" && !url.searchParams.has("recursive") ? Response.json({ truncated: false, tree: [{ path: "docs", type: "tree", mode: "040000", sha: "DOCS" }] }) : undefined),
      (url) => (url.pathname === "/repos/acme/product/git/trees/main" ? Response.json({ truncated: true, tree: [{ path: "a", type: "blob", mode: "100644", sha: "a" }] }) : undefined),
      (url) => (url.pathname === "/repos/acme/product/git/trees/DOCS" ? Response.json({ truncated: false, tree: [{ path: "intro.md", type: "blob", mode: "100644", sha: "i", size: 3 }] }) : undefined),
      (url) => (url.pathname === "/repos/acme/product/git/trees/cut" ? Response.json({ truncated: true, tree: [] }) : undefined),
    ]);
    const reg = await registry(fetch);
    const docs = JSON.parse((await reg.execute(call("github_tree", { repo: "acme/product", ref: "main", path: "docs" }))).output) as { entries: { path: string }[]; truncated: boolean };
    expect(docs.entries).toEqual([{ path: "docs/intro.md", type: "file", size: 3 }]);
    expect(docs.truncated).toBe(false);
    const unsure = await reg.execute(call("github_tree", { repo: "acme/product", ref: "cut", path: "docs" }));
    expect(unsure.output).toMatch(/GitHub cut the listing/);
    expect(unsure.output).not.toMatch(/Not found/);
  });

  it("keeps a large pull request's result whole JSON and says how many files were left out", async () => {
    const long = (i: number) => `docs/generated/${"x".repeat(140)}/${i}.md`;
    const pages = [0, 1, 2].map((p) => Array.from({ length: 100 }, (_, i) => ({ filename: long(p * 100 + i), status: "added", additions: 1, deletions: 0 })));
    const { fetch } = github([
      (url) => (url.pathname === "/repos/acme/product/pulls/9" ? Response.json({ number: 9, title: "Docs", body: "b".repeat(8_000), state: "open", merged: false, user: { login: "d" }, base: { ref: "main" }, head: { ref: "x" }, html_url: "u", labels: [] }) : undefined),
      (url) => (url.pathname === "/repos/acme/product/pulls/9/files" ? Response.json(pages[Number(url.searchParams.get("page")) - 1] ?? []) : undefined),
    ]);
    const reg = await registry(fetch);
    const res = await reg.execute(call("github_pr", { repo: "acme/product", number: 9 }));
    expect(res.isError).toBe(false);
    const pr = JSON.parse(res.output) as { files: unknown[]; files_truncated: boolean; files_omitted: number };
    expect(pr.files_truncated).toBe(true);
    expect(pr.files.length + pr.files_omitted).toBe(300);
    expect(res.output.length).toBeLessThanOrEqual(64_000);
  });

  it("keeps a file of escape-heavy text whole JSON under the cap", async () => {
    const nasty = '\u001b"\\'.repeat(20_000);
    const { fetch } = github([dirs({ "ansi.txt": "file" }), file("ansi.txt", nasty)]);
    const reg = await registry(fetch);
    const res = await reg.execute(call("github_file", { repo: "acme/product", path: "ansi.txt" }));
    expect(res.output.length).toBeLessThanOrEqual(64_000);
    const out = JSON.parse(res.output) as { content: string; truncated: boolean; next_offset: number };
    expect(out.truncated).toBe(true);
    expect(out.next_offset).toBe(out.content.length);
    expect(nasty.startsWith(out.content)).toBe(true);
  });

  it("pages past drafts to return the requested number of published releases", async () => {
    const all = [
      ...Array.from({ length: 12 }, (_, i) => ({ tag_name: `v${i}-draft`, draft: true })),
      ...Array.from({ length: 30 }, (_, i) => ({ tag_name: `v${30 - i}`, draft: false, published_at: "d", body: "notes" })),
    ];
    const { fetch, urls } = github([
      (url) => {
        if (url.pathname !== "/repos/acme/product/releases") return undefined;
        const per = Number(url.searchParams.get("per_page"));
        const page = Number(url.searchParams.get("page"));
        return Response.json(all.slice((page - 1) * per, page * per));
      },
    ]);
    const reg = await registry(fetch);
    const out = JSON.parse((await reg.execute(call("github_releases", { repo: "acme/product", limit: 5 }))).output) as { releases: { tag: string }[] };
    expect(out.releases).toHaveLength(5);
    expect(out.releases[0]!.tag).toBe("v30");
    expect(out.releases.every((r) => !r.tag.includes("draft"))).toBe(true);
    expect(urls.length).toBe(2);
  });
});
