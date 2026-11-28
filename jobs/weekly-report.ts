import { defineJob } from "../src/index.ts";
import { lastFullWeek } from "../src/util/dates.ts";

export default defineJob({
  name: "weekly-report",
  skill: "weekly-report",
  audience: "buyers",
  schedule: "weekly 1 09:45",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.logPerformance", "quiver.metrics", "analytics.read", "searchConsole.read"],
  timeoutSec: 600,
  hosted: true,
  pre: async (ctx) => lastFullWeek(ctx.now, ctx.timezone),
});
