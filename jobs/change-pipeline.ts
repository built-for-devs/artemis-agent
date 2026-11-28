import { GitHubConnector } from "../src/connectors/github.ts";
import { defineJob } from "../src/index.ts";
import { pollRepos } from "../src/triggers/poll.ts";

// Runs from /api/hooks/deploy (the webhook passes the event as input). The schedule is the
// poll fallback for hosts that can't receive webhooks; hosted: false keeps it to local and Railway.
export default defineJob({
  name: "change-pipeline",
  skill: "change-pipeline",
  webhook: "deploy",
  schedule: "every 30m",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.saveContent", "quiver.tasks", "repo.read"],
  timeoutSec: 600,
  hosted: false,
  pre: async (ctx) => {
    if (ctx.inputs["event"]) return { changes: [ctx.inputs["event"]] };
    if (!ctx.config.connectors.github) return { skip: "no GitHub token for polling" };
    if (ctx.config.watch.repos.length === 0) return { skip: "no watched repos" };
    const { changes, markSeen } = await pollRepos({
      github: new GitHubConnector({ token: ctx.config.connectors.github }),
      quiver: ctx.quiver,
      repos: ctx.config.watch.repos,
      branch: ctx.config.watch.branch,
    });
    if (changes.length === 0) return { skip: "no new merges", markSeen };
    return { changes, markSeen };
  },
});
