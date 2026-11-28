import { defineJob } from "../src/index.ts";
import { localDate } from "../src/util/dates.ts";

export default defineJob({
  name: "daily-review",
  skill: "daily-review",
  schedule: "daily 07:30",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.metrics", "quiver.tasks", "analytics.read", "searchConsole.read", "social.read"],
  timeoutSec: 600,
  hosted: true,
  pre: async (ctx) => ({ date: localDate(ctx.now, ctx.timezone) }),
});
