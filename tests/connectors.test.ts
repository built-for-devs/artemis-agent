import { describe, expect, it, vi } from "vitest";
import { LIMITS } from "../src/adapters/index.ts";
import { Outbound, targetOf, type OutboundAction } from "../src/connectors/index.ts";
import { GitHubConnector } from "../src/connectors/github.ts";
import { HttpError, requestJson } from "../src/connectors/http.ts";
import { AuthError, ConfigError, DecisionRequiredError, GovernanceRefusedError, RateLimitError } from "../src/errors.ts";
import { makeConfig } from "./helpers.ts";

const full = makeConfig({
  connectors: { linkedin: "li_token_123456", linkedinAuthor: "urn:li:person:abc", x: "x_token_123456", email: "re_123456789012345678", emailFrom: "team@relaywire.dev", github: "ghp_123456789012345678901234" },
});

type Call = { url: string; init: RequestInit | undefined };

function recorder(respond: (url: string, init?: RequestInit) => Response) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { calls, fetch };
}

describe("nothing publishes without a completed decision", () => {
  const actions: OutboundAction[] = [
    { connector: "linkedin", op: "post", text: "hi" },
    { connector: "x", op: "post", text: "hi" },
    { connector: "email", op: "send", to: ["a@b.dev"], subject: "s", html: "<p>x</p>" },
    { connector: "github", op: "pull_request", repo: "o/r", title: "t", body: "", files: [{ path: "a", content: "b" }] },
  ];
  it.each(actions)("outbound $connector without a decision id throws and makes no request", async (action) => {
    const fetch = vi.fn();
    const out = new Outbound({ config: full, fetch });
    for (const opts of [undefined, {}, { decisionId: "" }, { decisionId: "   " }]) {
      await expect(out.execute(action, opts as unknown as { decisionId: string })).rejects.toBeInstanceOf(DecisionRequiredError);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("governance sees the decision id and can refuse", async () => {
    const fetch = vi.fn();
    const seen: string[] = [];
    const out = new Outbound({
      config: full,
      fetch,
      governance: async (rec) => {
        seen.push(`${rec.decisionId}:${rec.connector}:${rec.target}`);
        throw new GovernanceRefusedError("policy");
      },
    });
    await expect(out.execute({ connector: "x", op: "post", text: "hello" }, { decisionId: "dec_1" })).rejects.toBeInstanceOf(GovernanceRefusedError);
    expect(seen).toEqual(["dec_1:x:5 chars"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an unconfigured connector", async () => {
    await expect(new Outbound({ config: makeConfig() }).execute({ connector: "x", op: "post", text: "t" }, { decisionId: "d" })).rejects.toBeInstanceOf(ConfigError);
  });
});

describe("connector requests match the providers' documented shapes", () => {
  it("LinkedIn Posts API", async () => {
    const r = recorder(() => new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:1" } }));
    const res = await new Outbound({ config: full, fetch: r.fetch }).execute({ connector: "linkedin", op: "post", text: "Hello" }, { decisionId: "d1" });
    expect(r.calls[0]!.url).toBe("https://api.linkedin.com/rest/posts");
    const h = r.calls[0]!.init!.headers as Record<string, string>;
    expect(h["Linkedin-Version"]).toBe("202611");
    expect(h["X-Restli-Protocol-Version"]).toBe("2.0.0");
    expect(JSON.parse(String(r.calls[0]!.init!.body))).toMatchObject({ author: "urn:li:person:abc", commentary: "Hello", visibility: "PUBLIC", lifecycleState: "PUBLISHED" });
    expect(res).toEqual({ id: "urn:li:share:1", url: "https://www.linkedin.com/feed/update/urn:li:share:1/" });
  });

  it("X API v2", async () => {
    const r = recorder(() => Response.json({ data: { id: "99" } }, { status: 201 }));
    const res = await new Outbound({ config: full, fetch: r.fetch }).execute({ connector: "x", op: "post", text: "Hi" }, { decisionId: "d1" });
    expect(r.calls[0]!.url).toBe("https://api.x.com/2/tweets");
    expect(JSON.parse(String(r.calls[0]!.init!.body))).toEqual({ text: "Hi" });
    expect(res.url).toBe("https://x.com/i/web/status/99");
  });

  it("Resend with an idempotency key per decision", async () => {
    const r = recorder(() => Response.json({ id: "em_1" }));
    await new Outbound({ config: full, fetch: r.fetch }).execute({ connector: "email", op: "send", to: ["a@b.dev"], subject: "S", text: "T" }, { decisionId: "d9" });
    expect(r.calls[0]!.url).toBe("https://api.resend.com/emails");
    expect((r.calls[0]!.init!.headers as Record<string, string>)["Idempotency-Key"]).toBe("decision:d9");
    expect(JSON.parse(String(r.calls[0]!.init!.body))).toEqual({ from: "team@relaywire.dev", to: ["a@b.dev"], subject: "S", text: "T" });
  });

  it("GitHub: branch, file, pull request", async () => {
    const r = recorder((url, init) => {
      if (url.includes("/pulls?")) return Response.json([]);
      if (url.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: "abc" } });
      if (url.includes("/git/ref/heads/artemis/")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (url.includes("/contents/docs/a.md?ref=")) return Response.json({ sha: "old", content: Buffer.from("before").toString("base64"), encoding: "base64" });
      if (url.endsWith("/pulls")) return Response.json({ html_url: "https://github.com/o/r/pull/3", number: 3 }, { status: 201 });
      return Response.json({ ok: init?.method }, { status: 201 });
    });
    const res = await new Outbound({ config: full, fetch: r.fetch }).execute(
      { connector: "github", op: "pull_request", repo: "o/r", base: "main", title: "Add llms.txt", body: "Fix 2", files: [{ path: "docs/a.md", content: "hello" }] },
      { decisionId: "d5" },
    );
    expect(r.calls.map((c) => `${c.init?.method} ${c.url.replace("https://api.github.com", "")}`)).toEqual([
      "GET /repos/o/r/pulls?head=o%3Aartemis%2Fdecision-d5&state=all&per_page=1",
      "GET /repos/o/r/git/ref/heads/artemis/decision-d5",
      "GET /repos/o/r/git/ref/heads/main",
      "POST /repos/o/r/git/refs",
      "GET /repos/o/r/contents/docs/a.md?ref=artemis%2Fdecision-d5",
      "PUT /repos/o/r/contents/docs/a.md",
      "POST /repos/o/r/pulls",
    ]);
    const put = JSON.parse(String(r.calls[5]!.init!.body));
    expect(put).toMatchObject({ branch: "artemis/decision-d5", sha: "old", content: Buffer.from("hello").toString("base64") });
    expect(JSON.parse(String(r.calls[6]!.init!.body)).body).toContain("Artemis decision: d5");
    expect(res).toEqual({ id: "3", url: "https://github.com/o/r/pull/3" });
    expect((r.calls[0]!.init!.headers as Record<string, string>)["X-GitHub-Api-Version"]).toBe("2022-11-28");
  });

  it("GitHub resumes: an existing PR for the decision is returned, an existing branch and unchanged files are reused", async () => {
    const withPr = recorder((url) => (url.includes("/pulls?") ? Response.json([{ html_url: "https://github.com/o/r/pull/8", number: 8 }]) : new Response("unexpected", { status: 500 })));
    const action: OutboundAction = { connector: "github", op: "pull_request", repo: "o/r", base: "main", title: "t", body: "", files: [{ path: "a.md", content: "same" }] };
    expect(await new Outbound({ config: full, fetch: withPr.fetch }).execute(action, { decisionId: "d6" })).toEqual({ id: "8", url: "https://github.com/o/r/pull/8" });
    expect(withPr.calls).toHaveLength(1);

    const branchOnly = recorder((url, init) => {
      if (url.includes("/pulls?")) return Response.json([]);
      if (url.includes("/git/ref/heads/")) return Response.json({ object: { sha: "b" } });
      if (url.includes("/contents/")) return Response.json({ sha: "s", content: Buffer.from("same").toString("base64"), encoding: "base64" });
      if (url.endsWith("/pulls") && init?.method === "POST") return Response.json({ html_url: "https://github.com/o/r/pull/9", number: 9 }, { status: 201 });
      return new Response("unexpected", { status: 500 });
    });
    expect(await new Outbound({ config: full, fetch: branchOnly.fetch }).execute(action, { decisionId: "d6" })).toEqual({ id: "9", url: "https://github.com/o/r/pull/9" });
    expect(branchOnly.calls.map((c) => c.init?.method ?? "GET")).toEqual(["GET", "GET", "GET", "POST"]);

    const raced = recorder((url, init) => {
      if (url.includes("/pulls?")) return Response.json(raced.calls.length > 2 ? [{ html_url: "https://github.com/o/r/pull/10", number: 10 }] : []);
      if (url.includes("/git/ref/heads/")) return Response.json({ object: { sha: "b" } });
      if (url.includes("/contents/")) return Response.json({ sha: "s", content: Buffer.from("same").toString("base64"), encoding: "base64" });
      if (init?.method === "POST") return Response.json({ message: "A pull request already exists" }, { status: 422 });
      return new Response("unexpected", { status: 500 });
    });
    expect(await new Outbound({ config: full, fetch: raced.fetch }).execute(action, { decisionId: "d6" })).toEqual({ id: "10", url: "https://github.com/o/r/pull/10" });
  });

  it("GitHub reads used by the change pipeline", async () => {
    const r = recorder((url) => {
      if (url.includes("/commits?")) return Response.json([{ sha: "s1", commit: { message: "m", committer: { date: "2026-11-27" } } }]);
      if (url.includes("/compare/")) return Response.json({ files: [{ filename: "a", status: "modified", additions: 1, deletions: 0 }], total_commits: 2 });
      if (url.includes("/commits/s1")) return Response.json({ sha: "s1", commit: { message: "m" }, files: [] });
      return Response.json({ default_branch: "main" });
    });
    const gh = new GitHubConnector({ token: "t", fetch: r.fetch });
    expect(await gh.listCommits("o/r", "main", "2026-11-01T00:00:00Z")).toEqual([{ sha: "s1", message: "m", date: "2026-11-27" }]);
    expect((await gh.compare("o/r", "a", "b")).commits).toBe(2);
    expect((await gh.getCommit("o/r", "s1")).sha).toBe("s1");
    expect(await gh.defaultBranch("o/r")).toBe("main");
  });

  it("maps 401, 429 and other errors", async () => {
    await expect(requestJson("x", "u", { fetch: async () => new Response("no", { status: 401 }) })).rejects.toBeInstanceOf(AuthError);
    const rl = requestJson("x", "u", { fetch: async () => new Response("", { status: 429, headers: { "retry-after": "30" } }) });
    await expect(rl).rejects.toBeInstanceOf(RateLimitError);
    await expect(requestJson("x", "u", { fetch: async () => new Response("x".repeat(400), { status: 500 }) })).rejects.toBeInstanceOf(HttpError);
    const ok = await requestJson("x", "u", { fetch: async () => new Response("not json", { status: 200, headers: { "content-type": "application/json" } }) });
    expect(ok.body).toBe("not json");
  });

  it("targets log ids and counts only", () => {
    expect(targetOf({ connector: "email", op: "send", to: ["a@b.dev", "c@d.dev"], subject: "secret subject" })).toBe("2 recipients");
    expect(targetOf({ connector: "github", op: "pull_request", repo: "o/r", title: "t", body: "", files: [{ path: "a", content: "b" }] })).toBe("o/r (1 files)");
  });

  it("every connector limit cites its documentation", () => {
    for (const l of Object.values(LIMITS)) {
      expect(l.docUrl).toMatch(/^https:\/\//);
      expect(l.max).toBeGreaterThan(0);
    }
  });
});
