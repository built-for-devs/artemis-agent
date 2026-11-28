// GitHub REST connector: reads for the change pipeline and polling, and one outbound
// action (open a pull request with a file change) used only by carry-out.
import { HttpError, requestJson, type FetchLike } from "./http.ts";

const API = "https://api.github.com";

export interface GitHubOptions {
  token: string;
  fetch?: FetchLike;
  timeoutMs?: number;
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
  private readonly timeoutMs: number | undefined;
  constructor(opts: GitHubOptions) {
    this.token = opts.token;
    this.f = opts.fetch;
    this.timeoutMs = opts.timeoutMs;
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
      ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}),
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
   * Opens a pull request with file changes, resuming from whatever an earlier attempt left:
   * an open or closed PR from the branch is returned as is, an existing branch is reused,
   * and a file already holding the content is not written again.
   * 1. GET /repos/{o}/{r}/pulls?head=&state=all   https://docs.github.com/en/rest/pulls/pulls#list-pull-requests
   * 2. GET /repos/{o}/{r}/git/ref/heads/{branch}  https://docs.github.com/en/rest/git/refs#get-a-reference
   * 3. POST /repos/{o}/{r}/git/refs               https://docs.github.com/en/rest/git/refs#create-a-reference
   * 4. PUT /repos/{o}/{r}/contents/{path}         https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents
   * 5. POST /repos/{o}/{r}/pulls                  https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request
   */
  async openPullRequest(input: PullRequestInput): Promise<{ url: string; number: number }> {
    const existingPr = await this.findPullRequest(input.repo, input.branch);
    if (existingPr) return existingPr;
    const base = input.base ?? (await this.defaultBranch(input.repo));
    if (!(await this.refSha(input.repo, input.branch))) {
      const baseSha = await this.refSha(input.repo, base);
      if (!baseSha) throw new HttpError("github", 404, `base branch ${base} not found in ${input.repo}`);
      try {
        await this.req("POST", `/repos/${input.repo}/git/refs`, { ref: `refs/heads/${input.branch}`, sha: baseSha });
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 422)) throw err; // created meanwhile
      }
    }
    for (const file of input.files) {
      const existing = await this.fileAt(input.repo, file.path, input.branch);
      if (existing?.text === file.content) continue;
      await this.req("PUT", `/repos/${input.repo}/contents/${encodePath(file.path)}`, {
        message: input.title,
        content: Buffer.from(file.content, "utf8").toString("base64"),
        branch: input.branch,
        ...(existing?.sha ? { sha: existing.sha } : {}),
      });
    }
    try {
      const pr = await this.req<{ html_url: string; number: number }>("POST", `/repos/${input.repo}/pulls`, {
        title: input.title,
        head: input.branch,
        base,
        body: input.body,
      });
      return { url: pr.html_url, number: pr.number };
    } catch (err) {
      const raced = err instanceof HttpError && err.status === 422 ? await this.findPullRequest(input.repo, input.branch) : undefined;
      if (raced) return raced;
      throw err;
    }
  }

  private async findPullRequest(repo: string, branch: string): Promise<{ url: string; number: number } | undefined> {
    const owner = repo.split("/")[0]!;
    const q = new URLSearchParams({ head: `${owner}:${branch}`, state: "all", per_page: "1" });
    const rows = await this.req<{ html_url: string; number: number }[]>("GET", `/repos/${repo}/pulls?${q.toString()}`);
    const pr = Array.isArray(rows) ? rows[0] : undefined;
    return pr ? { url: pr.html_url, number: pr.number } : undefined;
  }

  private async refSha(repo: string, branch: string): Promise<string | undefined> {
    try {
      const r = await this.req<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${encodePath(branch)}`);
      return r.object.sha;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** A file's text at a ref (default branch when omitted), or undefined when it does not exist. */
  async fileText(repo: string, path: string, ref?: string): Promise<string | undefined> {
    return (await this.fileAt(repo, path, ref))?.text;
  }

  /** GET /repos/{o}/{r}/contents/{path}?ref=: https://docs.github.com/en/rest/repos/contents#get-repository-content */
  private async fileAt(repo: string, path: string, ref?: string): Promise<{ sha: string; text: string | undefined } | undefined> {
    try {
      const r = await this.req<{ sha?: string; content?: string; encoding?: string }>("GET", `/repos/${repo}/contents/${encodePath(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`);
      if (typeof r.sha !== "string" && typeof r.content !== "string") return undefined;
      const text = typeof r.content !== "string" ? undefined : r.encoding === "base64" ? Buffer.from(r.content, "base64").toString("utf8") : r.content;
      return { sha: r.sha ?? "", text };
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return undefined;
      throw err;
    }
  }
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}
