# Artemis agent

The Artemis agent runs the Artemis plugin's skills unattended against a compatible Quiver Hosted workspace, and carries out the decisions people answer in Quiver. It runs scheduled jobs, reacts to merges and deploys, carries out answered decisions, and posts a summary to the workspace webhook when decisions are created or a job fails.

It holds no marketing state, memory or run state. Context, research, artifacts, decisions, memory, locks, dedupe keys and spend all live in Quiver. The agent writes to disk only its own run logs, plus the scheduler config that `artemis schedule install` is named for.

- TypeScript, ESM, Node.js 22.15.0 or later. MIT.
- Skills come from the plugin package (`artemis-plugin`, an npm git dependency on `tessak22/artemis#main`), so each skill has one copy. A job file is a thin pointer to a skill plus a schedule, tools and limits.
- One code path on every host: the agent loop runs in-process through the gateway. It never shells out to a CLI agent.

## Rules the code enforces

- **Context is read-only.** The Quiver client hides and refuses `apply_context_update`, `propose_context_update` and `action_proposal`, and never calls `answer_decision`. When a skill finds a reason to change context, it saves a research entry with the proposed wording and raises a `yes_no` decision; a person proposes it in a plugin session with their own key.
- **Nothing publishes without a completed decision.** Runs draft, save to Quiver and raise decisions. Only carry-out calls outbound connectors (LinkedIn, X, email, GitHub pull requests), only for a decision answered yes, and the connector layer throws without a decision id.
- **Score, don't gate.** Every scored output goes to the judge tier against the workspace rubric. At or above `high` it proceeds; below `low` it gets one redraft, then a decision; between, a decision. A sure-no hit is an automatic low. Public results always become decisions. A workspace with no rubric for the output type gets an `answer` decision asking for one; the agent never scores against a rubric it wrote.
- **One failure, one decision.** A 401 or 403 from Quiver, a model provider, Treg or a connector fails the run with `failed: auth <service>`, opens one `answer` decision naming the service, and pauses the job. Paused jobs are refused by Quiver at `run_started`; `artemis doctor` resumes a job once the service it was paused for passes, and answering the decision resumes it through carry-out.

## Install

Follow the [Artemis agent guide in the Quiver docs](https://www.quivergtm.dev/docs/quiver/artemis-agent) to check compatibility, run one job, and preview the schedule. For interactive work, use the [Artemis plugin](https://github.com/built-for-devs/artemis) instead.

> [!IMPORTANT]
> Standard Quiver Hosted and self-hosted Quiver do not currently expose all the tools the runner needs, including `get_rubric` and `list_decisions`. A regular token from **Settings → API tokens** is not an agent key. Use an agent-enabled endpoint and a workspace-scoped agent credential, and don't run jobs or install a schedule until `artemis doctor` passes.

## Config

`artemis.config.ts` (gitignored) is validated with zod when any command starts. Every secret comes from the environment through `env()`. A hosted deploy without a committed `artemis.config.ts` builds and uses `artemis.config.example.ts`, which reads everything from the environment.

```ts
import { defineConfig, env } from "./src/index.ts";

export default defineConfig({
  quiver: { url: env("QUIVER_MCP_URL") ?? "", key: env("QUIVER_AGENT_KEY") ?? "" },
  models: {
    provider: "anthropic",
    design: "claude-opus-5-5",
    draft: "claude-sonnet-5-5",
    judge: "claude-haiku-5-5",
    keys: { anthropic: env("ANTHROPIC_API_KEY"), openai: env("OPENAI_API_KEY") },
    spend: { perJobUsd: 2, perDayUsd: 20 },
  },
  host: "local",
  scoring: { high: 8, low: 5 },
  carryout: { everyMinutes: 30 },
  watch: { repos: ["acme/product"], branch: "main", deployHookSecret: env("DEPLOY_HOOK_SECRET") },
  connectors: {
    github: env("GITHUB_TOKEN"),
    linkedin: env("LINKEDIN_TOKEN"),
    linkedinAuthor: env("LINKEDIN_AUTHOR_URN"),
    x: env("X_TOKEN"),
    email: env("RESEND_API_KEY"),
    emailFrom: env("ARTEMIS_EMAIL_FROM"),
  },
  treg: { token: env("TREG_TOKEN"), org: env("TREG_ORG") },
  notify: { webhook: env("ARTEMIS_NOTIFY_WEBHOOK") },
  timezone: "Europe/Dublin",
});
```

| Key | Meaning |
|---|---|
| `quiver` | MCP endpoint (Streamable HTTP) and the agent's workspace-scoped key, sent as `Authorization: Bearer`. |
| `models` | Provider (`anthropic`, `openai`, `google`, `openrouter`), the model per tier, keys, spend caps. `review` (optional) names the reviewer `{ provider, model }`; `prices` adds or overrides USD per million tokens. A model with no price is refused, so the caps always hold. |
| `host` | `local`, `vercel`, `netlify` or `railway`. |
| `scoring` | Default `high` and `low` lines; a workspace rubric's own lines win. |
| `carryout.everyMinutes` | How often carry-out runs. |
| `watch` | Repos (`owner/name`) and branch for the deploy webhook and the poll fallback; `deployHookSecret` (16+ characters) verifies `X-Hub-Signature-256`. |
| `connectors` | Outbound connectors used by carry-out. LinkedIn needs `linkedinAuthor` (`urn:li:person:<id>` or `urn:li:organization:<id>`); `linkedinVersion` defaults to `202611`. Email needs `emailFrom`; `emailLists` names the recipient lists the agent may email (besides addresses already in Quiver context or integrations). `governance` is below. |
| `treg` | Optional. Unlocks the data adapter. |
| `notify.webhook` | Slack-compatible incoming webhook (`{ "text": ... }`). |
| `logs` | `dir` (default `runs`), `retentionDays` (default 30) and `content` (default `false`: model calls are logged as sizes and sha256 hashes; `true` logs prompts and output). |
| `http.timeoutMs` | Timeout for every outbound HTTP call: connectors, Treg, notify, governance and Quiver (default 30000). |
| `vercel.plan` | `hobby` (default) or `pro`. |
| `timezone` | IANA zone for every schedule. |

### Jobs

One file per job in `jobs/`:

```ts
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
```

Schedules: `weekly <0-7> HH:MM` (1 is Monday, 0 and 7 are Sunday), `daily HH:MM`, `every <n>m` (n divides 60), `every <n>h` (n divides 24). `hosted: false` keeps a long job off Vercel and Netlify. `pre()` returns facts for the prompt; it may return `skip` (the run ends with `<skill>: nothing new`) and `markSeen` (dedupe keys written to Quiver only after the run succeeds).

Tool scopes: `quiver.read`, `quiver.saveArtifact`, `quiver.saveContent`, `quiver.logPerformance`, `quiver.research`, `quiver.tasks`, `quiver.campaigns`, `quiver.metrics`, `quiver.visibility`, `quiver.memory`; `treg.read` (and `analytics.read`, `searchConsole.read`, `social.read`, `listening.read`, `enrichment.read`, which route through Treg); `repo.read` (GitHub commits and compares); `browser.read` (plain GET of public pages, as an AI crawler sees them). Quiver tools are offered with the server's own schemas. Code-only tools (`create_decision`, `complete_decision`, `run_started`, `run_finished`, `pause_job`, `mark_seen`, `spend` and the rest) are never offered to the model.

Shipped jobs: `weekly-report`, `daily-review`, `ai-visibility`, `agent-readiness`, `competitor-watch`, `listening`, `social-pipeline`, `content-performance`, `os-health`, `context-health`, and `change-pipeline` (deploy webhook, with an `every 30m` poll on hosts that keep it).

## Commands

Run from a built checkout as `node dist/src/cli.js <command>` (or `npm run artemis -- <command>`).

### `artemis doctor`

Checks the config, that Quiver answers with the agent key and lists the tools the agent needs (it names any Part 1 tool the server does not list), that context write tools are hidden, that each tier's model has a price, which provider keys are present, that each written-in Treg path is routed, that the GitHub token is accepted, that every job's skill is in the plugin, that the host's tooling is on `PATH`, and the telemetry mode. In OTLP mode it sends one test span and reports whether the endpoint accepted it. A job paused for `auth <service>` is resumed when every check for that service passes. Exit code 1 on any failure.

### `artemis run <job> [--force] [--audience <slug>]`

Runs one job now:

1. `run_started(job, timeout_sec, force)`. Quiver refuses when this job already finished today and its schedule is daily or weekly (`--force` or `FORCE=1` overrides), when another run of the job is `running` with an unexpired lock (never overridden), or when the job is paused. A run whose lock expired is marked `failed: lock expired` by Quiver; the agent opens an `answer` decision about it and starts fresh.
2. Loads only what the skill declares: the context fields in `artemis-reads`, the lists in `artemis-pulls`, the audience entry, and the rubric (`get_rubric`).
3. Builds the prompt: agent rules, conventions, the skill, the rubric, then context, `pre()` facts and inputs.
4. Runs the agent loop through the gateway with the job's tools, within `timeoutSec`.
5. Scores, redrafts once if low, runs the independent review, and creates decisions with `create_decision`. Each decision carries the idempotency key `<run_id>:<artifact_id>:<n>`.
6. `run_finished` with status, cost and the finding.

The finding, written to `agent_runs.summary`:

```json
{
  "headline": "0 unusual moves",
  "line": "The numbers held in their usual range, with 13 search clicks over 28 days.",
  "noted": [{ "metric": "search impressions, 28d", "value": 1596, "delta": 21, "range": "usual" }],
  "produced": [{ "kind": "artifact", "id": "art_81" }, { "kind": "decision", "id": "dec_12" }],
  "delivered": ["webhook"],
  "cost_usd": 0.42,
  "failed_step": null
}
```

`delta` and `range` are computed from Quiver's metric history (`get_metrics`): the range is the middle four of the metric's last eight points, `"not established"` with fewer.

### `artemis carryout`

Lists answered decisions and handles them one at a time, in the order they were answered, never in parallel:

| Answer | Action |
|---|---|
| `yes_no` yes with `action.params.connector` | The outbound action (`linkedin`/`x` `post`, `email` `send`, `github` `pull_request`), then `complete_decision` with the result URL. |
| `yes_no` yes without a connector | The named skill runs with the params. |
| `yes_no` no | `complete_decision` with no result. |
| `pick_one` | The originating skill runs with the chosen option. |
| `answer` | The originating skill runs with the text. An auth-failure decision resumes its job. |
| `yes_with_changes` | The originating skill runs with the note and raises a new decision. |

An outbound action runs only as the approver saw it: when a run raises it, the agent checks it against the job's tools and the config (email recipients from `connectors.emailLists` or Quiver; pull requests only to `watch.repos`/`watch.siteRepos`, never under `.github/`), writes the full payload into the decision summary and seals it with `params.payload_sha256`; carry-out refuses a missing or changed hash. Every outbound call carries `decision:<id>` (Resend `Idempotency-Key`, the GitHub branch `artemis/decision-<id>`, whose existing PR is returned), posts are skipped when the decision was already carried out, and once a connector call succeeds only `complete_decision` is retried. A cycle stops picking up decisions when the next one's worst case no longer fits before its deadline (the host's function limit), stops at a spend cap (one decision a day explains it), and on a connector 401/403 pauses `carryout-<connector>` with one decision until `artemis doctor` verifies that key or the decision is answered.

Any other failure completes the decision with the error and opens a new `answer` decision describing it. On a 429 carry-out waits one minute, then five, then stops that connector and leaves its remaining decisions `answered` for the next cycle. Per-connector ceilings (`src/adapters/<name>/limits.ts`, counted from decisions completed in Quiver inside the window) spread a burst of yeses across the day. A decision carried out more than 24 hours after it was answered gets a note saying so. Each cycle runs under its own run (`carryout`), so two cycles never overlap.

### `artemis schedule install [--dry-run | --uninstall]`

Writes the host's scheduler config for every scheduled job and carry-out. `--dry-run` prints every file and command instead. This is the only command that writes outside `runs/`:

| Host | Writes |
|---|---|
| local, macOS | `~/Library/LaunchAgents/dev.artemis.<job>.plist`, loaded with `launchctl bootstrap` |
| local, other | one managed block in the crontab, through `crontab -` |
| vercel | `vercel.json` `crons` and `functions`, `api/cron/[job].js`, `api/hooks/deploy.js` |
| netlify | `netlify.toml` block, `netlify/functions/artemis-*.mjs` |
| railway | nothing (in-process scheduler) |

### `artemis report`

Per skill: how often people's answers matched the recommendation, the average score, the lowest-scoring skills, and spend today and this month.

### `artemis logs <run_id> [--follow]`

Prints a run log from the local `runs/` folder; `--follow` tails a running job and stops when its root span is written.

### `artemis eval <skill> [--all]`

Runs every prompt in the skill's `evals/evals.json`, with `evals/quiver-overrides.json` applied when present (`replace`, then `add`, then `new` evals appended), through the gateway against `fixtures/workspace/` served by an in-process fake Quiver MCP server (context with two audiences, three research entries, one rubric, two competitors). The judge tier grades each assertion from the tool calls, the Quiver writes and the final output. Prints pass or fail per assertion and the cost; exits non-zero on any failure.

A workflow for the plugin repo, to copy into `.github/workflows/artemis-eval.yml` there:

```yaml
name: artemis eval
on:
  pull_request:
    paths: ["skills/**", "adapters/**"]
jobs:
  eval:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          path: plugin
      - uses: actions/checkout@v4
        with:
          repository: tessak22/artemis-agent
          path: agent
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
        working-directory: agent
      - run: npm run build
        working-directory: agent
      - run: node dist/src/cli.js eval --all
        working-directory: agent
        env:
          ARTEMIS_SKILLS_DIR: ${{ github.workspace }}/plugin
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # eval reads the fixture workspace through the in-process fake Quiver; the key only satisfies config validation.
          QUIVER_AGENT_KEY: fixture-workspace
```

## Hosts

Per-host detail lives in `src/hosts/<name>/README.md`.

- **Local** (`src/hosts/local`): launchd or cron on the operator's machine, same job files. Logs in `runs/`.
- **Vercel** (`src/hosts/vercel`): Hobby runs daily crons only (once per day, anywhere in the hour) and caps functions at 300 seconds; Pro gives per-minute cron and 800 seconds. Long jobs stay `hosted: false`. Cron calls carry `Authorization: Bearer $CRON_SECRET`.
- **Netlify** (`src/hosts/netlify`): a scheduled function per job enqueues (30-second limit), a background function runs it (15-minute ceiling). Works on Free.
- **Railway** (`src/hosts/railway`): one persistent process with the webhook server and an in-process scheduler. No function limits.

The deploy webhook is `POST /api/hooks/deploy` on every hosted target. It accepts GitHub `push` (to `watch.branch`), merged `pull_request` and successful `deployment_status` events, or any body `{ "repo": "owner/name", "sha": "..." }` signed the same way; verifies `X-Hub-Signature-256` (`sha256=` + HMAC-SHA256 of the raw body); dedupes by SHA with `last_seen` and `mark_seen` (marked only after the run succeeds); answers `202`; and then runs `change-pipeline` with the event (`waitUntil` on Vercel, the background function on Netlify, an in-process queue on Railway and local). A run refused because the job's lock is held leaves the SHA unseen, so the next delivery or poll retries it. Railway caps the body at 1 MB.

## Gateway

`src/gateway/` is the only module that imports a provider SDK (`@anthropic-ai/sdk`, `openai` for OpenAI and OpenRouter through its OpenAI-compatible base URL, `@google/genai`). `complete({ tier, system, messages, tools })` picks the model from config, refuses a call once the run's spend reaches `perJobUsd` or the day's (Quiver `spend("day")` plus this run) reaches `perDayUsd`, and fails the job when a call crosses either cap, which raises a decision. Every call is priced from `src/gateway/prices.ts` (or `models.prices`) and traced with tokens, cost, model and duration. The reviewer is a fresh call with only the output and the rubric, on a second provider when the workspace has two keys.

## Treg data adapter

`src/adapters/treg/` calls `https://treg.to/call/<provider>/<path>` with `X-Treg-Token` (and `X-Treg-Org` for a personal sign-in token); method, query and body pass through to the provider. The paths written in are DataForSEO's `serp/google/organic/live/advanced` (with `load_async_ai_overview: true` for AI Overviews) and `serp/google/ai_mode/live/advanced`; `artemis doctor` checks each is routed. A 402 (no Treg credit) is treated like an auth failure: one decision, job paused. Without Treg, skills that need paid data stop at that step and say what Treg would unlock; the Google engines in `ai-visibility` are skipped and the run says so.

## Observability

Every run emits one trace: a root span per job, a child span per step (start, pre, context, prompt, agent, each gateway call, score, review, each decision, finish, each carry-out action) with tokens, cost, model and Quiver ids as attributes. Logs are JSON lines carrying the run id.

- **Nothing configured:** on local and Railway each run writes `runs/<job>/<run_id>.jsonl`, pruned after 30 days; on Vercel and Netlify the same lines go to stdout and the host's log stream. Nothing is sent anywhere and Quiver holds no log bytes; `run_finished` writes the finding, status, cost and, on failure, the failed step and error.
- **What is logged:** prompts, model output, timings, tool names and Quiver ids. Keys and tokens are redacted before anything is written. Connector data is logged as ids and counts, never payloads.
- **OpenTelemetry:** with `OTEL_EXPORTER_OTLP_ENDPOINT` (and `OTEL_EXPORTER_OTLP_HEADERS` when the backend wants auth), the same spans and logs also export over OTLP/HTTP to Axiom, Datadog, Honeycomb, Langfuse, Grafana or anything else that speaks OTLP. Only the OpenTelemetry SDK is used.

## Governance adapter (optional)

Outbound calls in carry-out can be checked by Swytchcode when the team runs it:

```ts
connectors: {
  governance: { kind: "swytchcode", url: env("SWYTCHCODE_MCP_URL") ?? "", token: env("SWYTCHCODE_TOKEN") ?? "", tool: "artemis.outbound.check" },
},
```

Before every outbound action the agent calls the named tool on the team's Swytchcode MCP server (`swy mcp serve --bind`) with the decision id, connector, operation and a target summary (ids and counts only). An error result refuses the action, and the decision is completed with the refusal and a new `answer` decision. `tool` is whatever tool name the team's Swytchcode policy defines. Without governance, the agent's run log and the decision record in Quiver are the audit trail.

## Development

```sh
npm run lint    # tsc --noEmit over src, jobs and tests
npm test        # vitest with v8 coverage (80% threshold on src/, host entry points excluded)
npm run build   # tsc to dist/
```

Source uses `.ts` import specifiers with `rewriteRelativeImportExtensions`, so Node runs the TypeScript directly (`node src/cli.ts doctor` on Node 22.18 or newer) and `tsc` emits runnable `.js`.

## License

MIT. See `LICENSE`.
