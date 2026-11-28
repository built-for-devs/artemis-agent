import { defineJob } from "../src/index.ts";

export default defineJob({
  name: "listening",
  skill: "listening",
  schedule: "daily 09:00",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.research", "listening.read", "treg.read"],
  timeoutSec: 600,
  hosted: true,
  pre: async (ctx) => ({ seen_mentions: await ctx.quiver.lastSeen("listening") }),
});
