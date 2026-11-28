import { defineJob } from "../src/index.ts";

export default defineJob({
  name: "os-health",
  skill: "os-health",
  schedule: "weekly 5 16:00",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.tasks"],
  timeoutSec: 300,
  hosted: true,
  pre: async (ctx) => ({
    failed_runs: await ctx.quiver.listRuns({ status: "failed", limit: 50 }),
    jobs: await ctx.quiver.listJobs(),
  }),
});
