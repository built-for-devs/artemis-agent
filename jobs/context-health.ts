import { defineJob } from "../src/index.ts";

export default defineJob({
  name: "context-health",
  skill: "context-health",
  schedule: "weekly 5 15:00",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.research"],
  timeoutSec: 600,
  hosted: true,
});
