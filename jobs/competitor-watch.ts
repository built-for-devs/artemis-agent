import { defineJob } from "../src/index.ts";

export default defineJob({
  name: "competitor-watch",
  skill: "competitor-watch",
  schedule: "daily 08:00",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.research", "browser.read", "treg.read"],
  timeoutSec: 600,
  hosted: true,
});
