import { defineJob } from "../src/index.ts";
import { lastFullWeek } from "../src/util/dates.ts";

export default defineJob({
  name: "content-performance",
  skill: "content-performance",
  schedule: "weekly 1 08:30",
  tools: ["quiver.read", "quiver.logPerformance", "quiver.metrics", "analytics.read"],
  timeoutSec: 600,
  hosted: true,
  pre: async (ctx) => lastFullWeek(ctx.now, ctx.timezone),
});
