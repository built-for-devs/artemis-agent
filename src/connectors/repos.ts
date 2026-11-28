// Which GitHub repos the agent may touch, and what a repo name or ref may look like.
// Reads (github_commit, github_compare) and pull requests both go through here.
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
