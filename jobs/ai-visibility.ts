import { defineJob } from "../src/index.ts";
import { localDate } from "../src/util/dates.ts";

// Thirty prompts on six engines is 180 answers plus 180 scoring calls: a long run, kept off serverless hosts.
export default defineJob({
  name: "ai-visibility",
  skill: "ai-visibility",
  schedule: "weekly 2 06:00",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.visibility", "quiver.metrics", "treg.read"],
  timeoutSec: 1800,
  hosted: false,
  pre: async (ctx) => ({
    date: localDate(ctx.now, ctx.timezone),
    path: ctx.config.treg.token ? "treg" : "model-keys",
    engines_with_keys: Object.entries(ctx.config.models.keys)
      .filter(([, key]) => Boolean(key))
      .map(([provider]) => provider),
    google_engines: ctx.config.treg.token ? "via treg (dataforseo organic with AI Overview, AI Mode)" : "skipped: treg not configured",
  }),
});
