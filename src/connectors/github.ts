// GitHub REST connector: reads for the change pipeline and polling, and one outbound
// action (open a pull request with a file change) used only by carry-out.
import { requestJson, type FetchLike } from "./http.ts";

const API = "https://api.github.com";

export interface GitHubOptions {
  token: string;
  fetch?: FetchLike;
}

export interface FileChange {
  path: string;
  content: string;
}

export interface PullRequestInput {
  repo: string;
  base?: string;
  branch: string;
  title: string;
  body: string;
  files: FileChange[];
}

export class GitHubConnector {
  private readonly token: string;
  private readonly f: FetchLike | undefined;
  constructor(opts: GitHubOptions) {
    this.token = opts.token;
    this.f = opts.fetch;
  }

  private headers(): Record<string, string> {
    // https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api#headers
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "artemis-agent",
    };
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await requestJson<T>("github", `${API}${path}`, {
      method,
      headers: this.headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(this.f ? { fetch: this.f } : {}),
    });
    return res.body;
  }

  /** GET /repos/{owner}/{repo}: https://docs.github.com/en/rest/repos/repos#get-a-repository */
  async defaultBranch(repo: string): Promise<string> {
    const r = await this.req<{ default_branch: string }>("GET", `/repos/${repo}`);
    return r.default_branch;
  }

  /** GET /repos/{owner}/{repo}/commits?sha=&since=: https://docs.github.com/en/rest/commits/commits#list-commits */
  async listCommits(repo: string, branch: string, since?: string): Promise<{ sha: string; message: string; date: string }[]> {
    const q = new URLSearchParams({ sha: branch, per_page: "50" });
    if (since) q.set("since", since);
    const rows = await this.req<{ sha: string; commit: { message: string; committer?: { date?: string } } }[]>(
      "GET",
      `/repos/${repo}/commits?${q.toString()}`,
    );
    return rows.map((c) => ({ sha: c.sha, message: c.commit.message, date: c.commit.committer?.date ?? "" }));
  }

  /** GET /repos/{owner}/{repo}/compare/{basehead}: https://docs.github.com/en/rest/commits/commits#compare-two-commits */
  async compare(repo: string, base: string, head: string): Promise<{ files: { filename: string; status: string; additions: number; deletions: number; patch?: string }[]; commits: number }> {
    const r = await this.req<{ files?: { filename: string; status: string; additions: number; deletions: number; patch?: string }[]; total_commits: number }>(
      "GET",
      `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    );
    return { files: r.files ?? [], commits: r.total_commits };
  }

  /** GET /repos/{owner}/{repo}/commits/{ref}: https://docs.github.com/en/rest/commits/commits#get-a-commit */
  async getCommit(repo: string, sha: string): Promise<{ sha: string; message: string; files: { filename: string; status: string; patch?: string }[] }> {
    const r = await this.req<{ sha: string; commit: { message: string }; files?: { filename: string; status: string; patch?: string }[] }>(
      "GET",
      `/repos/${repo}/commits/${encodeURIComponent(sha)}`,
    );
    return { sha: r.sha, message: r.commit.message, files: r.files ?? [] };
  }

  /**
   * Opens a pull request with file changes:
   * 1. GET /repos/{o}/{r}/git/ref/heads/{base}   https://docs.github.com/en/rest/git/refs#get-a-reference
   * 2. POST /repos/{o}/{r}/git/refs               https://docs.github.com/en/rest/git/refs#create-a-reference
   * 3. PUT /repos/{o}/{r}/contents/{path}         https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents
   * 4. POST /repos/{o}/{r}/pulls                  https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request
   */
  async openPullRequest(input: PullRequestInput): Promise<{ url: string; number: number }> {
    const base = input.base ?? (await this.defaultBranch(input.repo));
    const ref = await this.req<{ object: { sha: string } }>("GET", `/repos/${input.repo}/git/ref/heads/${encodeURIComponent(base)}`);
    await this.req("POST", `/repos/${input.repo}/git/refs`, { ref: `refs/heads/${input.branch}`, sha: ref.object.sha });
    for (const file of input.files) {
      const existing = await this.fileSha(input.repo, file.path, input.branch);
      await this.req("PUT", `/repos/${input.repo}/contents/${file.path.split("/").map(encodeURIComponent).join("/")}`, {
        message: input.title,
        content: Buffer.from(file.content, "utf8").toString("base64"),
        branch: input.branch,
        ...(existing ? { sha: existing } : {}),
      });
    }
    const pr = await this.req<{ html_url: string; number: number }>("POST", `/repos/${input.repo}/pulls`, {
      title: input.title,
      head: input.branch,
      base,
      body: input.body,
    });
    return { url: pr.html_url, number: pr.number };
  }

  /** A file's text at a ref (default branch when omitted), or undefined when it does not exist. */
  async fileText(repo: string, path: string, ref?: string): Promise<string | undefined> {
    try {
      const r = await this.req<{ content?: string; encoding?: string }>(
        "GET",
        `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
      );
      if (typeof r.content !== "string") return undefined;
      return r.encoding === "base64" ? Buffer.from(r.content, "base64").toString("utf8") : r.content;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return undefined;
      throw err;
    }
  }

  /** GET /repos/{o}/{r}/contents/{path}?ref=: https://docs.github.com/en/rest/repos/contents#get-repository-content */
  private async fileSha(repo: string, path: string, ref: string): Promise<string | undefined> {
    try {
      const r = await this.req<{ sha?: string }>(
        "GET",
        `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
      );
      return r.sha;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return undefined;
      throw err;
    }
  }
}
