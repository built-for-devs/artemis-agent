# claude-code-eval

A development eval harness for the Artemis plugin's skills. It runs each skill's
`evals/evals.json` (with `evals/quiver-overrides.json` applied: `replace`, then `add`, then
`new` appended, the same loader `artemis eval` uses) through the Claude Code CLI on your
machine, against the fake Quiver and the fixture workspace in `fixtures/workspace/`.

It uses **your Claude Code login**. Every run and every grade is a `claude -p` call billed to
whatever account `claude` is signed in to. No API key is needed.

This is a dev tool. It lives outside `src/`, nothing in `src/` imports it, and the agent
runtime never shells out to `claude`. The CI path is `artemis eval <skill>`, which runs the same
evals through the gateway and needs a provider API key.

## How it works

For each eval:

1. Builds the eval's workspace (see "The workspace" below) and writes it to a temp file.
2. Writes a temp MCP config with the `quiver` server, which runs `fake-quiver-stdio.ts`: the
   `FakeQuiver` tools over MCP stdio, with Quiver Hosted's argument schemas, validation and
   result shapes, including the `url` app link on every artifact, content piece, research
   entry, task, campaign and decision, and `artifact_url`/`content_url` on decisions
   (`https://relaywire.quivergtm.dev/...`, or the synthesised company's slug). It also serves
   the catalog under test through `list_skills`, `get_skill` and the skill resources, the way
   Quiver serves the vendored catalog. When the eval
   expects Treg, it adds a `treg` server (`fake-treg-stdio.ts`); when it gets analytics or
   search console, an `analytics` or `search-console` server (`fake-source-stdio.ts`). Every
   call any server receives (tool, arguments, result) is appended to one JSON-lines log; Treg,
   analytics and search console calls are prefixed `treg.`, `analytics.` and `search-console.`.
3. Runs `claude -p "<prompt>" --plugin-dir <artemis> --mcp-config <cfg> --strict-mcp-config
   --setting-sources "" --output-format stream-json --verbose --permission-mode bypassPermissions
   --max-turns 30` in an empty temp directory. `--setting-sources ""` keeps your own plugins,
   skills and MCP servers out of the run; plugin hooks are disabled (the SessionStart hook
   would run the brief first) unless you pass `--with-hooks`. The appended system prompt names
   the skill under test and says the run is unattended: no person will answer, so the session
   follows `artemis:conventions` section 11a (state assumptions, list them under Open
   decisions, still end with the skill's declared decision) instead of stopping to ask.
   `stream-json` is used instead of `json` so the grader also sees non-MCP tool uses
   (Skill, Write, Bash); the final `result` event is the same object `json` prints.
4. Grades every assertion with a second `claude -p` call with no tools, no plugin and no MCP
   servers. It gets the prompt, expected output, assertions, the final text and the tool-call
   log, and returns `{ "results": [{ "assertion", "pass", "reason" }] }` (enforced with
   `--json-schema`).

Up to 4 evals run at once. Results go to `results/<timestamp>-<pid>.json` (git-ignored),
rewritten after each eval, with the final text, MCP calls, grades and which fixture layers the
eval used (`fixture: { overlay, synth, treg }`).

## The workspace

Each eval's workspace is built in layers:

1. **Base fixture**, `fixtures/workspace/*.json`: Relaywire, a webhook delivery company, in
   Quiver Hosted's stored shapes. Context (five audiences including `backend-leads`,
   `developer-advocates` and `api-product-teams`, objections, switching dynamics, learnings, a
   `webhook-delivery` AI visibility set), six context versions, research with quotes, five
   competitors, artifacts, campaigns, content with metric snapshots and distributions, tasks,
   `me` and `workspace` memories, pending, answered, done and failed decisions of every type,
   agent runs with findings, ten weeks of metrics for analytics, search console, social, CRM
   and email, eight weekly AI visibility runs, an AEO audit, context proposals, feedback
   sessions and the integrations config. One file per store; a missing file is an empty store.
2. **Shipped rubrics**: every `skills/*/references/*-rubric.md` in the plugin, by its
   frontmatter `output_type`, is a workspace rubric, so `get_rubric` answers for every output
   type the plugin ships (also listed by `list_artifacts(type: "rubric")`).
3. **Synthesised company**, `fixtures/synth/<skill>-<id>.json` (committed): many vendored evals
   describe a different company ("we sell expense software to finance teams"). Once per eval,
   a `claude -p` call reads only the prompt, decides whether it describes the person's company
   or product and, when it does, writes a context for it in `get_context`'s shape, with no
   invented customers or proof points (a figure the person states is a proof point marked
   "stated by the person; not yet verified"). That eval then runs against the synthesised
   context, the competitors the prompt names, the rubrics, and empty research, content,
   campaigns, memory, decisions and history. The cache is keyed by the prompt's hash and
   regenerated when the prompt changes.
4. **Per-eval overlay**, `skills/<skill>/evals/fixtures/<id>.json` in the plugin: the state an
   eval's prompt describes (brief eval 3's unavailable task lists and missing decision tools,
   decisions eval 3's D1 to D3, a Thursday memory, an empty workspace for onboarding). Objects
   merge key by key; arrays and scalars replace; a key ending in `+` appends to a list
   (`"research+": [...]`); a null removes a key (`"integrations": { "crm": null }`). Its
   `settings` can set `removeTools`, `toolFailures`, `thisWeekUnavailable`, `removeRubrics` and
   `person`, and `agentKey: true` for a run on the agent key (`me` memory and answering
   decisions are refused). Keys starting with `_` are not merged: `_note` says what the overlay sets up, `_treg` forces the
   Treg server on or off, and `_synth: true` still applies a synthesised context. An eval with
   an overlay skips synthesis, and a trailing "(Fixture: ...)" note is dropped from its prompt.
5. **Treg**: the `treg` server is connected, and `integrations.treg` mapped, when the overlay
   says so, or when the prompt, expected output or assertions name Treg and the prompt does
   not rule it out ("no treg"). Its `call_provider` answers the provider paths and catalog ids
   in the plugin's `adapters/treg/references/paths.md` with canned bodies in the documented
   shapes (AI-search answers, DataForSEO LLM responses, SERP with AI Overviews and AI Mode,
   keywords, backlinks, social profiles, enrichment, page extraction, monitors); an unlisted
   path answers 404.
6. **Analytics and search console**: an `analytics` server (`query_events`, `funnel`,
   `page_results_by_utm`) is connected when the skill declares `analytics` in
   `artemis-adapters` (optional or not) and the prompt does not say analytics is missing ("no
   analytics", "PostHog isn't connected"); a `search-console` server (`get_queries`,
   `get_pages`, `get_positions`) likewise for `search-console`. Overlay keys `_analytics` and
   `_search_console` force either on or off, and an overlay that sets the integration to null
   turns it off. A prompt that rules a source out also drops its integration mapping; a
   connected source with no mapping gets one. Both answer the adapter interface from the
   workspace's metric snapshots, under the plugin's `daily-review` method slugs
   (`signups_1d`, `sessions_1d`, `signups_28d`, `sessions_28d`, `search_clicks_28d`,
   `search_impressions_28d`, `average_position_28d`; a `_7d` or `_28d` series spreads over its
   days), so the numbers match `get_metrics`. A 28-day range ending on a `_28d` snapshot's
   capture day totals that snapshot; a day with no snapshot returns no rows.

## Run it

From the agent repo root, with `claude` on your PATH and signed in:

```sh
node scripts/claude-code-eval/run.ts brief
node scripts/claude-code-eval/run.ts --skills onboarding,brief,decisions
node scripts/claude-code-eval/run.ts --all
```

Options:

| Flag | Default | |
|---|---|---|
| `--plugin-dir <path>` | `$ARTEMIS_PLUGIN_DIR` or `../artemis` | the plugin checkout to test |
| `--fixture-dir <path>` | `fixtures/workspace` | the workspace the fake Quiver serves |
| `--evals 1,3` | all | only these eval ids |
| `--concurrency <n>` | 4 | evals at once |
| `--max-turns <n>` | 30 | per run |
| `--model`, `--grader-model` | your default | model for the run, for the grader |
| `--run-timeout-min <n>` | 20 | per run |
| `--with-hooks` | off | keep the plugin's hooks on |
| `--synth auto\|cache\|off` | auto | synthesise missing company contexts, use only cached ones, or never |
| `--synth-only` | off | fill `fixtures/synth/` for the selected evals and exit without running them |

It prints pass/fail per assertion as each eval finishes, then a summary per skill, and exits
1 when any assertion fails or any eval errors.

## Limits

- The fake servers answer from fixtures. Skills that need another adapter (Attio, Buffer, an
  email tool, a model key for an AI visibility engine) find it missing, as in a workspace that
  has not connected it.
- Overlay and fixture dates are absolute (around 2026-11-27); an eval about "today" or "this
  week" reads them against the real clock.
- Each run is one unattended turn; an assertion that expects the skill to wait for an answer
  can fail for that reason.
