import { defineJob } from "../src/index.ts";

export default defineJob({
  name: "agent-readiness",
  skill: "agent-readiness",
  schedule: "weekly 3 06:30",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.visibility", "browser.read", "repo.read"],
  timeoutSec: 900,
  hosted: false,
});
