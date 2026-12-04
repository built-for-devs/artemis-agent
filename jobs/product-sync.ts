import { defineJob, productReposStatus } from "../src/index.ts";

// Weekly: reads each product repo's README, docs and recent releases, and proposes context
// updates (new proof points, stale claims corrected) for a person to accept in Quiver.
// Opt-in: copy it into a client's jobs folder only when product repos are set. Without
// product repos or a GitHub token it skips and says why.
export default defineJob({
  name: "product-sync",
  skill: "product-sync",
  schedule: "weekly 3 06:00",
  tools: ["quiver.read", "quiver.propose", "repo.read"],
  timeoutSec: 600,
  hosted: true,
  pre: (ctx) => {
    const status = productReposStatus(ctx.config);
    if (status.state !== "ready") return { skip: status.message };
    return {
      productRepos: status.repos,
      intent:
        "Keep Quiver context true to the product. For each product repo, read the README, the docs folder and the releases published since releasesSince. Propose context updates with propose_context_update only where the repo shows something context lacks (a shipped capability or a number for proofPoints) or contradicts (a stale claim to correct). Cite the file path or release tag as evidence. Propose nothing when context already matches.",
      releasesSince: new Date(ctx.now.getTime() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10),
    };
  },
});
