// Which GitHub repos the agent may touch, and what a repo name or ref may look like.
// Pull requests may target watch.repos and watch.siteRepos only. The read tools (repo.read)
// may also read product.repos.
import type { ArtemisConfig } from "../config.ts";

export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_PATTERN = /^[A-Za-z0-9_./-]{1,200}$/;

export function isRepoName(repo: string): boolean {
  return REPO_PATTERN.test(repo) && !repo.includes("..");
}

export function isRefName(ref: string): boolean {
  return REF_PATTERN.test(ref) && !ref.includes("..") && !ref.startsWith("/") && !ref.endsWith("/");
}

/** watch.repos plus the configured site repos, lowercased. */
export function allowedRepos(config: ArtemisConfig): string[] {
  return [...new Set([...config.watch.repos, ...config.watch.siteRepos].map((r) => r.toLowerCase()))];
}

/** Returns the repo as configured; throws when the name is malformed or not configured. */
export function assertAllowedRepo(config: ArtemisConfig, repo: string): string {
  if (!isRepoName(repo)) throw new Error(`repo "${repo}" is not owner/name`);
  const hit = [...config.watch.repos, ...config.watch.siteRepos].find((r) => r.toLowerCase() === repo.toLowerCase());
  if (!hit) throw new Error(`repo ${repo} is not in watch.repos or watch.siteRepos`);
  return hit;
}

export function assertRef(ref: string): string {
  if (!isRefName(ref)) throw new Error(`ref "${ref}" is not a branch, tag or SHA`);
  return ref;
}

/** Every repo the read tools may read: product.repos, watch.repos and watch.siteRepos, as configured. */
export function readableRepos(config: ArtemisConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of [...config.product.repos, ...config.watch.repos, ...config.watch.siteRepos]) {
    if (seen.has(r.toLowerCase())) continue;
    seen.add(r.toLowerCase());
    out.push(r);
  }
  return out;
}

/** Returns the repo as configured; throws when the name is malformed or the read tools may not read it. */
export function assertReadableRepo(config: ArtemisConfig, repo: string): string {
  if (!isRepoName(repo)) throw new Error(`repo "${repo}" is not owner/name`);
  const hit = readableRepos(config).find((r) => r.toLowerCase() === repo.toLowerCase());
  if (!hit) throw new Error(`repo ${repo} is not in product.repos, watch.repos or watch.siteRepos`);
  return hit;
}

export interface ProductReposStatus {
  /** off: no product repos set. no-token: repos set without a GitHub token. ready: the repos can be read. */
  state: "off" | "no-token" | "ready";
  repos: string[];
  /** One plain line for doctor or a job's skip reason. */
  message: string;
}

/** Whether product repo reading is set up, in words a client can act on. */
export function productReposStatus(config: ArtemisConfig): ProductReposStatus {
  const repos = [...config.product.repos];
  if (repos.length === 0) {
    return { state: "off", repos, message: "No product repos are set (ARTEMIS_PRODUCT_REPOS), so product-sync has nothing to read. Nothing else is affected." };
  }
  if (!config.connectors.github) {
    return {
      state: "no-token",
      repos,
      message: `Product repos are set (${repos.join(", ")}) but GITHUB_TOKEN is not, so they can't be read. Add a read-only GitHub token. Other jobs are not affected.`,
    };
  }
  return { state: "ready", repos, message: `Product repos can be read: ${repos.join(", ")}.` };
}
