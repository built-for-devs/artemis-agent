// Poll fallback for hosts that can't receive webhooks: list commits on each watched repo's
// branch and return the ones Quiver has no seen key for. The caller marks them seen
// after the run that used them succeeds.
import type { GitHubConnector } from "../connectors/github.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { deploySource } from "./webhook.ts";

export interface NewChange {
  repo: string;
  sha: string;
  message: string;
  date: string;
}

export async function pollRepos(opts: {
  github: GitHubConnector;
  quiver: QuiverClient;
  repos: string[];
  branch: string;
  since?: string;
}): Promise<{ changes: NewChange[]; markSeen: { source: string; keys: string[] }[] }> {
  const changes: NewChange[] = [];
  const markSeen: { source: string; keys: string[] }[] = [];
  for (const repo of opts.repos) {
    const source = deploySource(repo);
    const commits = await opts.github.listCommits(repo, opts.branch, opts.since);
    const state = await opts.quiver.lastSeen(source, commits.map((c) => c.sha));
    const seen = new Set(state.seen);
    // First poll of a repo: record the head as the baseline instead of announcing history.
    if (state.lastKey === null) {
      const head = commits[0];
      if (head) markSeen.push({ source, keys: [head.sha] });
      continue;
    }
    const fresh = commits.filter((c) => !seen.has(c.sha));
    if (fresh.length === 0) continue;
    for (const c of fresh) changes.push({ repo, ...c });
    markSeen.push({ source, keys: fresh.map((c) => c.sha) });
  }
  return { changes, markSeen };
}
