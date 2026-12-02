---
name: demo-report
description: "A weekly report used by the agent's tests."
metadata:
  artemis-inputs: "week range (default the last full Monday, Sunday week), audience"
  artemis-reads: "positioning, voice, aiVisibility"
  artemis-pulls: "research, competitors, unknown-list"
  artemis-writes: "artifact, metric-snapshot"
  artemis-adapters: "analytics, search-console (optional), treg (optional, paid data)"
  artemis-output-type: "demo-report"
  artemis-public: "false"
  artemis-decision: "none"
---

# Demo report

Load `artemis:conventions` first.

Read `get_context`, then `get_metrics(source, metric, since)`. Load `references/method.md` for the usual range.

Write the report.
