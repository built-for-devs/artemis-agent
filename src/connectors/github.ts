// GitHub REST connector: reads for the change pipeline, polling and the repo.read tools, and
// one outbound action (open a pull request with a file change) used only by carry-out.
import { AuthError, parseRetryAfter, RateLimitError, TimeoutError } from "../errors.ts";
import { DEFAULT_TIMEOUT_MS, HttpError, requestJson, type FetchLike } from "./http.ts";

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

  /**
   * GET for the read tools. Errors come back in plain words: 404 and 403 as GitHubReadError
   * (the run goes on), a rate limit as RateLimitError with the reset time, and 401 as
   * AuthError (the token itself was refused, so the job pauses).
   */
  private async readJson<T>(path: string, what: string): Promise<T> {
    const timeoutMs = this.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = AbortSignal.timeout(timeoutMs);
    let text: string;
    let res: Response;
    try {
      res = await (this.f ?? fetch)(`${API}${path}`, { method: "GET", headers: this.headers(), signal: timer });
      text = await readCappedText(res, READ_MAX_BYTES, what);
    } catch (err) {
      if (timer.aborted) throw new TimeoutError(`github timed out after ${timeoutMs} ms`);
      throw err;
    }
    if (res.ok) {
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new GitHubReadError(res.status, `GitHub sent something that is not JSON for ${what}.`);
      }
    }
    throw readError(res.status, res.headers, text, what);
  }

  /** GET /repos/{o}/{r}/contents/{path}?ref=: a file, a directory listing, or another entry type. */
  async contents(repo: string, path: string, ref?: string): Promise<RepoContents> {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const raw = await this.readJson<unknown>(`/repos/${repo}/contents/${encodePath(path)}${q}`, `${path} in ${repo}${ref ? ` at ${ref}` : ""}`);
    if (Array.isArray(raw)) {
      return { type: "dir", entries: raw.map((e: Record<string, unknown>) => ({ name: String(e["name"] ?? ""), path: String(e["path"] ?? ""), type: String(e["type"] ?? ""), size: Number(e["size"] ?? 0) })) };
    }
    const r = (raw ?? {}) as Record<string, unknown>;
    const type = String(r["type"] ?? "");
    if (type !== "file") return { type: "other", entryType: type || "unknown" };
    return {
      type: "file",
      path: String(r["path"] ?? path),
      sha: String(r["sha"] ?? ""),
      size: Number(r["size"] ?? 0),
      encoding: String(r["encoding"] ?? ""),
      content: typeof r["content"] === "string" ? (r["content"] as string) : "",
    };
  }

  /**
   * The root tree SHA of a ref (branch, tag or commit, slashes allowed), from
   * GET /repos/{o}/{r}/commits?sha=&per_page=1: https://docs.github.com/en/rest/commits/commits#list-commits
   * The ref travels as a query parameter, so "release/1.0" needs no path tricks.
   */
  async treeShaOf(repo: string, ref: string): Promise<string> {
    const rows = await this.readJson<{ commit?: { tree?: { sha?: string } } }[]>(
      `/repos/${repo}/commits?${new URLSearchParams({ sha: ref, per_page: "1" }).toString()}`,
      `${ref} in ${repo}`,
    );
    const sha = Array.isArray(rows) ? rows[0]?.commit?.tree?.sha : undefined;
    if (!sha) throw new GitHubReadError(404, `Not found: ${ref} in ${repo}.`);
    return sha;
  }

  /**
   * GET /repos/{o}/{r}/git/trees/{tree_sha}: https://docs.github.com/en/rest/git/trees#get-a-tree
   * recursive lists everything below the tree (GitHub may cut it short).
   */
  async tree(repo: string, treeSha: string, recursive = true): Promise<{ truncated: boolean; entries: TreeEntry[] }> {
    const r = await this.readJson<{ truncated?: boolean; tree?: { path: string; type: string; mode?: string; sha?: string; size?: number }[] }>(
      `/repos/${repo}/git/trees/${encodeURIComponent(treeSha)}${recursive ? "?recursive=1" : ""}`,
      `the file tree of ${repo}`,
    );
    return {
      truncated: r.truncated === true,
      entries: (r.tree ?? []).map((e) => ({ path: e.path, type: e.type, mode: e.mode ?? "", sha: e.sha ?? "", ...(typeof e.size === "number" ? { size: e.size } : {}) })),
    };
  }

  /** GET /repos/{o}/{r}: the default branch, for reads that name no ref. */
  async defaultBranchForRead(repo: string): Promise<string> {
    const r = await this.readJson<{ default_branch?: string }>(`/repos/${repo}`, repo);
    if (!r.default_branch) throw new GitHubReadError(200, `GitHub did not say which branch is the default for ${repo}.`);
    return r.default_branch;
  }

  /** GET /repos/{o}/{r}/pulls/{n}: https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request */
  async pull(repo: string, number: number): Promise<PullInfo> {
    const r = await this.readJson<Record<string, unknown>>(`/repos/${repo}/pulls/${number}`, `pull request #${number} in ${repo}`);
    const side = (v: unknown): string => String((v as { ref?: unknown } | null)?.ref ?? "");
    return {
      number: Number(r["number"] ?? number),
      title: String(r["title"] ?? ""),
      body: typeof r["body"] === "string" ? (r["body"] as string) : "",
      state: String(r["state"] ?? ""),
      merged: r["merged"] === true,
      mergedAt: typeof r["merged_at"] === "string" ? (r["merged_at"] as string) : null,
      author: String((r["user"] as { login?: unknown } | null)?.login ?? ""),
      base: side(r["base"]),
      head: side(r["head"]),
      url: String(r["html_url"] ?? ""),
      labels: Array.isArray(r["labels"]) ? (r["labels"] as { name?: unknown }[]).map((l) => String(l?.name ?? "")).filter(Boolean) : [],
    };
  }

  /** GET /repos/{o}/{r}/pulls/{n}/files, 100 a page, up to maxFiles: https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files */
  async pullFiles(repo: string, number: number, maxFiles: number): Promise<{ files: { path: string; status: string; additions: number; deletions: number }[]; more: boolean }> {
    const files: { path: string; status: string; additions: number; deletions: number }[] = [];
    for (let page = 1; files.length < maxFiles; page++) {
      const rows = await this.readJson<{ filename: string; status: string; additions: number; deletions: number }[]>(
        `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
        `the files of pull request #${number} in ${repo}`,
      );
      files.push(...rows.map((f) => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })));
      if (rows.length < 100) return { files: files.slice(0, maxFiles), more: files.length > maxFiles };
    }
    return { files: files.slice(0, maxFiles), more: true };
  }

  /** GET /repos/{o}/{r}/releases?per_page=: https://docs.github.com/en/rest/releases/releases#list-releases */
  async releases(repo: string, perPage: number, page = 1): Promise<ReleaseInfo[]> {
    const rows = await this.readJson<Record<string, unknown>[]>(`/repos/${repo}/releases?per_page=${perPage}&page=${page}`, `the releases of ${repo}`);
    return rows.map((r) => ({
      tag: String(r["tag_name"] ?? ""),
      name: String(r["name"] ?? ""),
      date: String(r["published_at"] ?? r["created_at"] ?? ""),
      draft: r["draft"] === true,
      prerelease: r["prerelease"] === true,
      url: String(r["html_url"] ?? ""),
      body: typeof r["body"] === "string" ? (r["body"] as string) : "",
    }));
  }
}

export interface TreeEntry {
  path: string;
  /** blob, tree or commit (a submodule). */
  type: string;
  /** Git file mode: 120000 is a symbolic link. */
  mode: string;
  sha: string;
  size?: number;
}

export type RepoContents =
  | { type: "file"; path: string; sha: string; size: number; encoding: string; content: string }
  | { type: "dir"; entries: { name: string; path: string; type: string; size: number }[] }
  | { type: "other"; entryType: string };

export interface PullInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  merged: boolean;
  mergedAt: string | null;
  author: string;
  base: string;
  head: string;
  url: string;
  labels: string[];
}

export interface ReleaseInfo {
  tag: string;
  name: string;
  date: string;
  draft: boolean;
  prerelease: boolean;
  url: string;
  body: string;
}

/** Largest GitHub response the read tools accept (a recursive tree of a very large repo can exceed it). */
export const READ_MAX_BYTES = 16 * 1024 * 1024;

/** The body as text, refusing more than max bytes (by Content-Length, then while reading). */
async function readCappedText(res: Response, max: number, what: string): Promise<string> {
  const tooBig = (): GitHubReadError => new GitHubReadError(res.status, `GitHub's answer for ${what} is larger than ${Math.round(max / 1024 / 1024)} MB; ask for less (a narrower path).`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw tooBig();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A GitHub read that failed in a way the model should hear about and work around (not found, no access). */
export class GitHubReadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubReadError";
    this.status = status;
  }
}

/** Maps a failed read to an error a person or the model can act on. */
export function readError(status: number, headers: Headers, body: string, what: string): Error {
  const remaining = headers.get("x-ratelimit-remaining");
  const limited = status === 429 || (status === 403 && (remaining === "0" || /rate limit/i.test(body)));
  if (limited) {
    const retry = parseRetryAfter(headers.get("retry-after"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    const when = retry ? `in ${retry} seconds` : Number.isFinite(reset) && reset > 0 ? `after ${new Date(reset * 1000).toISOString()}` : "later";
    return new RateLimitError("github", retry, `GitHub rate limit reached while reading ${what}. Stop reading GitHub for this run; it resets ${when}.`);
  }
  if (status === 401) return new AuthError("github", 401, "auth github: 401 the GitHub token was refused. Renew GITHUB_TOKEN.");
  if (status === 403) {
    return new GitHubReadError(403, `GitHub refused access to ${what} (403). The token needs read-only Contents, Pull requests and Metadata access to this repo.`);
  }
  if (status === 404) {
    return new GitHubReadError(404, `Not found: ${what}. The repo, path, ref or number does not exist, or the token cannot see this repo.`);
  }
  const detail = body.length > 200 ? `${body.slice(0, 200)}...` : body;
  return new GitHubReadError(status, `GitHub answered ${status} for ${what}${detail ? `: ${detail}` : ""}.`);
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}
