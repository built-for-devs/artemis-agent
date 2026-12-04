> **Using a gtm-stack repo? Follow its RUNBOOK; this README is for contributors and direct installs.** A gtm-stack repo installs this agent as a pinned dependency and runs it through `npm run <script>` (`npm run doctor` runs `artemis doctor`). The commands below that start with `node dist/src/cli.js` are for a clone of this repo.

<h1 align="center">Artemis agent</h1>

<p align="center">
  The self-host runner for Artemis: loads skills from Quiver over MCP, runs them unattended, and carries out the decisions your team answers there.
</p>

<p align="center">
  <a href="#jobs">11 shipped jobs</a> ·
  <a href="https://github.com/built-for-devs/artemis">The Artemis catalog</a> ·
  <a href="https://www.quivergtm.dev/docs/quiver/artemis-agent">Agent guide</a> ·
  <a href="LICENSE">MIT</a>
</p>

---

**Contents:** [How it works](#how-it-works) · [Quick start](#quick-start) · [What a run looks like](#what-a-run-looks-like) · [Config](#config) · [Commands](#commands) · [Hosts](#hosts) · [Use as a dependency](#use-as-a-dependency) · [Gateway](#gateway) · [Treg](#treg-data-adapter) · [Observability](#observability) · [Bug reports](#bug-reports) · [Governance](#governance-adapter-optional) · [Troubleshooting](#troubleshooting) · [Development](#development)

Quiver is the context layer and serves the [Artemis catalog](https://github.com/built-for-devs/artemis) over its MCP. Claude users run Artemis through that MCP: they connect Quiver in Claude, ask for work in plain words, and put recurring work on Claude scheduled tasks. They need nothing from this repo.

This repo is the self-host path. It is for:

- teams on **OSS Quiver** who run their own deployment,
- **self-hosters** who want Artemis on their own host (a laptop, Vercel, Netlify or Railway) with their own model keys and spend caps,
- teams that **don't use Claude**: the runner works with Anthropic, OpenAI, Google or OpenRouter models.

The runner loads each skill with Quiver's `get_skill`, so there is one copy of the catalog in play: the one the Quiver deployment pins. It runs skills on a schedule and when a deploy lands, scores each output against the workspace's rubric, and saves the results and decisions to Quiver. When a person answers a decision yes, the runner carries out the action.

Five rules hold in the code:

- **The agent never changes context itself.** The Quiver client hides and refuses `apply_context_update`, `action_proposal` and `restore_context_version`, and it never calls `answer_decision`. A job with the `quiver.propose` scope may call `propose_context_update`, which only creates a proposal: a person accepts or rejects it in Quiver. Without that scope, a skill that finds a reason to change context saves a research entry with the proposed wording and raises a `yes_no` decision.
- **Nothing leaves the workspace without a yes.** Runs draft, save to Quiver and raise decisions. Only carry-out calls outbound connectors (LinkedIn, X, email, GitHub pull requests), and only for a decision answered yes. The connector layer throws without a decision id.
- **Score, don't gate.** Every scored output goes to the judge tier against the workspace rubric. At or above `high` it proceeds. Below `low` it gets one redraft, then a decision. Between the two lines it raises a decision. A sure-no hit is an automatic low. Public results always become decisions. The rubric is the one `get_skill` returns: the workspace's own when Quiver has one, else the catalog's shipped rubric. A skill with an output type and neither rubric gets an `answer` decision asking for one, and the agent never scores against a rubric it wrote.
- **One failure, one decision.** A 401 or 403 from Quiver, a model provider, Treg or a connector fails the run with `failed: auth <service>`, opens one `answer` decision naming the service, and pauses the job. `artemis doctor` resumes the job once the service passes its checks. Answering the decision resumes it through carry-out.
- **It holds no state of its own.** Context, research, artifacts, decisions, memory, run locks, dedupe keys and spend all live in Quiver. The agent writes only its own run logs and the scheduler config that `artemis schedule install` writes.

## How it works

```mermaid
flowchart LR
  subgraph Host["Your host: laptop, Vercel, Netlify or Railway"]
    Sched["Scheduler or deploy webhook"] --> Run["artemis run job"]
    Carry["artemis carryout"]
  end
  Run -- "get_skill, reads, run_started / run_finished" --> Q[("Quiver workspace")]
  Run -- "draft, score, review" --> M["Model provider"]
  Run -- "artifacts and decisions" --> Q
  Run -. "optional paid data" .-> T["Treg"]
  Person(["A person in your team"]) -- "answers the decision" --> Q
  Q -- "answered decisions" --> Carry
  Carry -- "only for a yes" --> C["LinkedIn, X, email, GitHub PR"]
```

A job runs a skill and leaves its results in Quiver. Anything that would leave the workspace waits there as a decision. Carry-out acts only on the decisions a person has answered.

## Quick start

1. **Check the prerequisites.** You need Node.js 22.18.0 or later, git, and a Quiver deployment that exposes the runner's tools, including `run_started` for run tracking and `create_decision` for results that need a human decision. Hosted Quiver and open-source Quiver both serve these tools, and `doctor` in step 4 confirms that your deployment has them. You also need the Artemis catalog through `list_skills` and `get_skill` or a [local catalog](#offline-and-air-gapped-use).

2. **Clone and install.**

   ```sh
   git clone https://github.com/built-for-devs/artemis-agent.git
   cd artemis-agent
   npm install
   ```

3. **Create your config and set the keys.** The config reads every secret from the environment.

   ```sh
   cp artemis.config.example.ts artemis.config.ts
   export QUIVER_MCP_URL=https://<slug>.quivergtm.dev/api/mcp
   export QUIVER_AGENT_KEY=qvr_...   # the workspace's agent key
   export ANTHROPIC_API_KEY=...      # or the key for your models.provider, see Config
   ```

   Your workspace URL is preferred. On Hosted, that's `https://<slug>.quivergtm.dev/api/mcp`, replacing `<slug>` with the part before `.quivergtm.dev` in your workspace URL. The shared URL, `https://www.quivergtm.dev/api/mcp`, also works with an agent key, because the key resolves its own workspace. It's the example config's default when `QUIVER_MCP_URL` is unset. On a compatible self-hosted deployment, use its full `/api/mcp` URL. Use an **Agent MCP key**, not a personal key, an ordinary API token or the Artemis plugin's shared OAuth connector. On Hosted, a workspace admin creates it in **Settings → API tokens**: under **Create a token**, pick **Agent MCP key** (only admins see the choice). It can't change context or answer decisions. `doctor` tells you which kind of key you have on its first Quiver line. See the [agent guide](https://www.quivergtm.dev/docs/quiver/artemis-agent) for details.

4. **Build and run the checks.**

   ```sh
   npm run build
   node dist/src/cli.js doctor
   ```

   `doctor` checks what your jobs need and prints one line per check, at one of three levels:

   - `ok`: fine.
   - `WARN`: worth fixing, but every job still runs. For example, a job's audience the workspace doesn't have, an empty context section a job reads, or a short `CRON_SECRET`.
   - `FAIL`: a loaded job can't run until you fix it. For example, a personal key instead of an Agent MCP key, a model key the provider rejects (for the provider your jobs or reviews use; a spare key is a `WARN`), a Treg token Treg rejects when a job reads paid data, a job's skill missing from the catalog, or a hosted job whose timeout is longer than the Vercel plan allows.

   `doctor` exits 1 only when there is a `FAIL` line. Don't run a job or install a schedule until it exits 0; `WARN` lines don't block that. The checks cover: the key kind and the Quiver tools your jobs use; each job's audience and the context sections its skill reads; the skill tools and every job's skill; each model key, tested with a models-list call to its provider (no part of a key is printed, only its length); Treg routing; the GitHub token; the host; `CRON_SECRET` and job timeouts on Vercel; and telemetry. A passing run on Linux, on Hosted with the example config, looks like this. On macOS, the host check looks for `launchctl` instead of `crontab`; with `host: "vercel"` there is no local scheduler check.

   ```text
   ok = fine · WARN = worth fixing, jobs still run · FAIL = a job can't run until you fix it
   ok   config     config: loaded: host local, timezone Europe/Dublin, 11 jobs
   ok   quiver     key: Agent MCP key: 77 tools, and it can't change context or answer decisions, as it should be
   ok   quiver     tools the jobs need: all there for 11 jobs
   ok   bugs       bug reports: mode ask, at most 10 a day
   ok   bugs       report_bug served: Quiver serves report_bug
   ok   anthropic  design model: claude-opus-5-5, price known
   ok   anthropic  draft model: claude-sonnet-5-5, price known
   ok   anthropic  judge model: claude-haiku-5-5, price known
   ok   anthropic  model key: set (108 chars), Anthropic accepted it
   ok   treg       configured: not configured: Google AI Overviews, AI Mode and paid data are skipped
   ok   skills     skill tools listed: list_skills, get_skill
   ok   skills     job skills in Quiver: 175 skills, catalog f54d0b7…
   WARN context    job audiences: weekly-report writes for audience 'buyers', which this workspace doesn't have. The job will run without an audience. Add it in Quiver → Context, or change the job's audience.
   ok   host       crontab found: on PATH
   ok   telemetry  mode: local: runs/<job>/<run_id>.jsonl
   ```

   The tool and skill counts depend on your Quiver version. Every `WARN` and `FAIL` line says what's wrong, whether it blocks a job, and the one thing to do; see also [Troubleshooting](#troubleshooting).

5. **Run one job by hand.** This calls the model and writes artifacts and decisions to your workspace.

   ```sh
   node dist/src/cli.js run daily-review
   ```

   It prints the run's status, its `run_id`, the [finding](#what-a-run-looks-like) and `usage`: model calls, input and output tokens and cost, by model and tier. A new workspace with no metrics connected gets a short finding that says so:

   ```json
   {
     "status": "done",
     "run_id": "c6fd89b8-ae00-4fdc-b4a5-5735e805d10c",
     "reason": null,
     "finding": { "headline": "0 new", "line": "No source is connected and Quiver has no metric snapshots, so no number was read; ...", "produced": [], "cost_usd": 0.1977, "failed_step": null, "usage": [...] },
     "usage": [
       { "provider": "anthropic", "model": "claude-sonnet-5-5", "tier": "draft", "calls": 2, "input_tokens": 63149, "output_tokens": 1066, "cost_usd": 0.205437 }
     ]
   }
   ```

   The run also shows on the workspace's **Runs** page, and `node dist/src/cli.js logs <run_id>` prints its local log. A second run of the same job that day is refused as `already_ran_today` unless you pass `--force`.

6. **Preview, then install the schedule.**

   ```sh
   node dist/src/cli.js schedule install --dry-run
   node dist/src/cli.js schedule install
   ```

   On macOS this writes LaunchAgents and loads them with `launchctl`. Other hosts are covered under [Hosts](#hosts).

7. **Answer a decision and carry it out.** When a run raises a decision, answer it on the workspace's **Decisions** page or with `/artemis:decisions` in Claude. The schedule runs carry-out every 30 minutes (`carryout.everyMinutes`); to run it now:

   ```sh
   node dist/src/cli.js carryout
   ```

   It prints what it did, declined, failed or left for the next cycle.

## What a run looks like

`node dist/src/cli.js run daily-review` runs these steps. Each one is a span in the run's trace.

1. **Start.** The agent calls `get_skill(name, audience, host: "runner", job, timeout_sec, schedule, force)`. Quiver returns the skill and opens the run under the job's name, and the agent uses the `run_id` it returns. Quiver refuses the run (`run_id: null`, `refused: { reason }`) if the job already finished a run that day and its schedule is daily or weekly (`--force` or `FORCE=1` overrides this), if another run holds an unexpired lock (never overridden), or if the job is paused. A run whose lock expired is marked failed and returned in `expired_run_ids`; the agent opens one decision for each. When `get_skill` opens no run and refuses nothing (a local catalog, below), the agent calls `run_started` with the same arguments. A Quiver that doesn't list or know `get_skill` fails the run with one `answer` decision, "Quiver doesn't serve Artemis skills: upgrade Quiver or set ARTEMIS_SKILLS_DIR", and pauses the job until `doctor` sees the skill tools. If loading fails after `get_skill` opened a run, that run is closed as failed at `start`.
2. **Load.** It reads only what the skill declares: the context fields in `artemis-reads`, the lists in `artemis-pulls` and the audience entry. The rubric came with `get_skill`. When the payload was too large for one tool result, `get_skill` lists the rubric and example as MCP resources and the agent reads them.
3. **Prompt.** It builds the prompt from the agent rules, then what `get_skill` returned: the conventions, the skill, its template, the rubric, the example and the adapter for each category the workspace's integrations config names. Then the context, the `pre()` facts and the inputs. Reference files the skill cites are listed as resources the model reads with `read_skill_resource`.
4. **Work.** It runs the agent loop through the gateway with the job's tools, within `timeoutSec`. On Vercel and Netlify the deadline is counted from when the invocation started, and stops short of the host's limit (see [Host time limits](#host-time-limits)).
5. **Score and decide.** It scores the output, redrafts once if the score is low, runs an independent review, and creates decisions with `create_decision`. Each decision carries the idempotency key `<run_id>:<artifact_id>:<n>`.
6. **Finish.** It calls `run_finished` with the status, cost, finding and `usage` (one entry per provider, model and tier; Quivers that don't store it ignore it).

A run that fails still lists everything it saved before the failure in `produced`, and its headline says so (`2 saved, then failed at the scoring step`). Each draft it saved gets a note in `noted` saying the run failed after saving it; the draft's status is left as it is. The failure raises one `pick_one` decision, **Retry now**, **Pause this job** or **Dismiss**, with a one-sentence summary and the error, cut short, as its reason. The same failure in other jobs that day adds a comment to that decision instead of raising another. Auth failures and spend caps keep their own decisions.

When a job names an audience the workspace doesn't have, the run goes on (with the ICP when the context has one), adds a note to `noted` and logs `audience.missing`.

The finding is written to `agent_runs.summary`. For example:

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

`delta` and `range` are computed from Quiver's metric history (`get_metrics`), not by the model: the range is the middle four of the metric's last eight points, and `"not established"` with fewer than eight.

When a decision is answered, `artemis carryout` handles it:

| Answer | Action |
|---|---|
| `yes_no` yes with `action.params.connector` | The outbound action (`linkedin` or `x` `post`, `email` `send`, `github` `pull_request`), then `complete_decision` with the result URL. |
| `yes_no` yes without a connector | The named skill runs with the params, under its own run `carryout-rerun-<decision id>` (schedule `other`), so it never takes the scheduled job's lock. |
| `yes_no` no | `complete_decision` with no result. |
| `pick_one` | The originating skill runs with the chosen option. |
| `answer` | The originating skill runs with the text. An auth-failure decision resumes its job. |
| `yes_with_changes` | The originating skill runs with the note and raises a new decision. |
| Run failure: **Retry now** | The job runs again, forced, under its own run, for each job that failed this way, with the failed run's deploy event and audience. On Vercel each job is started in its own invocation (its cron URL with `?force=1&retry=<decision>`), and counts as retried once a later cycle finds its run; elsewhere it runs inside carry-out, and one that doesn't fit the cycle waits for the next. Progress is kept in Quiver's run state, so a cycle that dies never runs a job twice. A job held by another run's lock is retried next cycle. When a job can't be retried (no production URL, a job longer than any cycle) or a retry hits the day spend cap, the decision stays answered with a comment saying what to do. It closes once every job has had its attempt. |
| Run failure: **Pause this job** | `pause_job` for each job that failed this way, with the reason. |
| Run failure: **Dismiss** | `complete_decision` with no result. |

An outbound action runs only as the approver saw it. When a run raises it, the agent checks the action against the job's tools and the config (email recipients from `connectors.emailLists` or Quiver; pull requests only to `watch.repos` or `watch.siteRepos`, never under `.github/`). It writes the full payload into the decision summary and seals it with `params.payload_sha256`. Carry-out refuses a missing or changed hash. Every outbound call carries `decision:<id>` as its idempotency key (Resend `Idempotency-Key`; the GitHub branch `artemis/decision-<id>`, whose existing PR is returned). A post already carried out is skipped. Once a connector call succeeds, only `complete_decision` is retried.

Carry-out runs one decision at a time, in the order they were answered, under its own runner run (`run_started` with `host: "runner"`). Its timeout stays under the carry-out interval, so the lock (timeout plus five minutes) is gone before the next cycle starts. On a connector 401 or 403 it pauses `carryout-<connector>` with one decision. On a 429 it waits one minute, then five, then stops that connector until the next cycle. Any other failure completes the decision with the error and opens a new `answer` decision that describes it.

## Config

In this repo, `artemis.config.ts` is gitignored; a gtm-stack repo commits its own, which reads every secret from the environment. The config is validated with zod when any command starts. A hosted deploy that does not commit it builds and uses `artemis.config.example.ts`, which reads everything from the environment. The example file is:

```ts
// Copy to artemis.config.ts and edit. Every secret comes from the host's environment.
// Hosted deploys that do not commit artemis.config.ts use this file as it is.
import { defineConfig, env } from "./src/index.ts";

const list = (value: string | undefined): string[] => (value ? value.split(",").map((s) => s.trim()).filter(Boolean) : []);

export default defineConfig({
  quiver: { url: env("QUIVER_MCP_URL") ?? "https://www.quivergtm.dev/api/mcp", key: env("QUIVER_AGENT_KEY") ?? "" },
  models: {
    provider: "anthropic",
    design: "claude-opus-5-5",
    draft: "claude-sonnet-5-5",
    judge: "claude-haiku-5-5",
    keys: {
      anthropic: env("ANTHROPIC_API_KEY"),
      openai: env("OPENAI_API_KEY"),
      google: env("GEMINI_API_KEY"),
      openrouter: env("OPENROUTER_API_KEY"),
    },
    spend: { perJobUsd: 2, perDayUsd: 20 },
  },
  host: (env("ARTEMIS_HOST") as "local" | "vercel" | "netlify" | "railway" | undefined) ?? "local",
  scoring: { high: 8, low: 5 },
  carryout: { everyMinutes: 30 },
  watch: { repos: list(env("ARTEMIS_WATCH_REPOS")), branch: "main", deployHookSecret: env("DEPLOY_HOOK_SECRET") },
  product: { repos: list(env("ARTEMIS_PRODUCT_REPOS")), sites: list(env("ARTEMIS_PRODUCT_SITES")) },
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
  timezone: env("ARTEMIS_TIMEZONE") ?? "Europe/Dublin",
});
```

The config file is searched in this order: `--config`, `ARTEMIS_CONFIG`, `./artemis.config.ts` (its built copy `dist/artemis.config.js` is used instead when it is at least as new), the package's `artemis.config.ts`, then the example (built, then source). In a client repo that installs the agent as a package, only `--config`, `ARTEMIS_CONFIG`, `./artemis.config.ts` and `./artemis.config.js` are tried; see [Use as a dependency](#use-as-a-dependency).

| Key | Meaning |
|---|---|
| `quiver` | MCP endpoint (Streamable HTTP) and the agent's workspace-scoped key, sent as `Authorization: Bearer`. |
| `models` | Provider (`anthropic`, `openai`, `google` or `openrouter`), the model for each tier (`design`, `draft`, `judge`), keys and spend caps. `review` (optional) names the reviewer `{ provider, model }`. `prices` adds or overrides USD per million tokens (`inputPerMTok`, `outputPerMTok`, and optionally `cacheReadPerMTok`, `cacheWritePerMTok`). A model with no price is refused, so the caps always hold. `maxOutput` (optional) sets the most output tokens to ask a model for, by model name, for scoring, grading and review; those calls never ask for more than 20,000. |
| `host` | `local`, `vercel`, `netlify` or `railway`. |
| `jobsDir` | Optional. Folder of job files, relative to the working directory. `ARTEMIS_JOBS_DIR` overrides it. Default: `jobs/` in this checkout (`dist/jobs/` when built), `./jobs` in a client repo. |
| `scoring` | Default `high` and `low` lines. A workspace rubric's own lines win. |
| `carryout.everyMinutes` | How often carry-out runs: 11 or more (a cycle's lock lasts at least 10 minutes; a smaller value is raised to 11 with a warning), rounded up to an even cron interval (11 runs every 12 minutes). `artemis doctor` shows the interval and lock. |
| `watch` | Repos (`owner/name`) and branch for the deploy webhook and the poll fallback. `siteRepos` lists more repos that carry-out may open pull requests against without watching them. `deployHookSecret` (16 or more characters) verifies `X-Hub-Signature-256`. |
| `product.repos` | Optional. Product repos (`owner/name`) the model may read with the `repo.read` tools. Needs `connectors.github`. See [Product repos](#product-repos). |
| `product.sites` | Your own domains (`acme.dev`). A job with both `repo.read` and `browser.read` (such as `agent-readiness`) fetches pages only on these and their subdomains. Shared hosts and public suffixes (`vercel.app`, `github.io`, `co.uk`) are refused: use your own domain, such as `acme.vercel.app`. See [Product repos](#product-repos). |
| `connectors` | Outbound connectors used by carry-out. LinkedIn needs `linkedinAuthor` (`urn:li:person:<id>` or `urn:li:organization:<id>`); `linkedinVersion` defaults to `202611`. Email needs `emailFrom`; `emailLists` names the recipient lists the agent may email, besides addresses already in Quiver context or integrations. `governance` is below. |
| `treg` | Optional. Unlocks the data adapter. |
| `notify.webhook` | Slack-compatible incoming webhook, sent as `{ "text": ... }`. |
| `bugReports` | `mode`: `ask` (default), `auto` or `off`, and `maxPerDay` (default 10). See [Bug reports](#bug-reports). |
| `logs` | `dir` (default `runs`), `retentionDays` (default 30) and `content` (default `false`: model calls are logged as sizes and sha256 hashes; `true` logs prompts and output). |
| `http.timeoutMs` | Timeout for every outbound HTTP call: connectors, Treg, notify, governance and Quiver (default 30000). |
| `vercel.plan` | `hobby` (default), `pro` or `enterprise`. Sets the function limit (`maxDuration`: 300 s on Hobby, 800 s on Pro and Enterprise) and how often a schedule may run (every 15 minutes at most on Hobby). Enterprise gets Pro's limits. |
| `vercel.url` | The production origin (https, no path) carry-out starts retried jobs at, when `VERCEL_PROJECT_PRODUCTION_URL` isn't set. |
| `timezone` | IANA zone for every schedule. `UTC` when the config leaves it out; the example config reads `ARTEMIS_TIMEZONE` and falls back to `Europe/Dublin`. |

### Environment variables

Every variable this repo's config and code read. Secrets come only from the environment.

A gtm-stack repo reads more variables: its `artemis.config.ts` maps them onto config keys, so they work only through that file (or your own config, if you map them the same way). Its `.env.example` is the full list for a gtm-stack repo.

| gtm-stack variable | Config key |
|---|---|
| `ARTEMIS_MODEL_PROVIDER` | `models.provider` |
| `ARTEMIS_MODEL_DESIGN`, `ARTEMIS_MODEL_DRAFT`, `ARTEMIS_MODEL_JUDGE` | `models.design`, `models.draft`, `models.judge` |
| `ARTEMIS_SPEND_PER_JOB_USD`, `ARTEMIS_SPEND_PER_DAY_USD` | `models.spend.perJobUsd`, `models.spend.perDayUsd` |
| `ARTEMIS_BUG_REPORTS`, `ARTEMIS_BUG_REPORTS_PER_DAY` | `bugReports.mode`, `bugReports.maxPerDay` |
| `ARTEMIS_VERCEL_PLAN` | `vercel.plan` (`hobby`, `pro` or `enterprise`) |
| `ARTEMIS_CARRYOUT_EVERY_MINUTES` | `carryout.everyMinutes` |
| `ARTEMIS_PRODUCT_REPOS` | `product.repos` (comma-separated `owner/name`) |

This repo's own config reads the variables below.

| Variable | Used by | Purpose |
|---|---|---|
| `QUIVER_AGENT_KEY` | `quiver.key` | Required. The workspace's agent key. |
| `QUIVER_MCP_URL` | `quiver.url` | Your workspace's full `/api/mcp` URL is preferred. If unset, the example config falls back to the shared `https://www.quivergtm.dev/api/mcp`, which also works because an agent key resolves its own workspace. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` | `models.keys` | Model provider keys. The key for `models.provider` is required. Adding a second provider's key moves draft reviews to that provider: it is billed for reviews and sees the drafts. Set `models.review` to choose the reviewer yourself. |
| `ARTEMIS_HOST` | `host` | `local` (default), `vercel`, `netlify` or `railway`. |
| `ARTEMIS_TIMEZONE` | `timezone` | Default `Europe/Dublin`. |
| `ARTEMIS_WATCH_REPOS` | `watch.repos` | Comma-separated `owner/name` list. |
| `ARTEMIS_PRODUCT_REPOS` | `product.repos` | Comma-separated `owner/name` list of product repos the agent may read. See [Product repos](#product-repos). |
| `ARTEMIS_PRODUCT_SITES` | `product.sites` | Comma-separated list of your own domains, such as `acme.dev,acme.io`. Needed by any job that reads repos and fetches pages, such as `agent-readiness`. |
| `DEPLOY_HOOK_SECRET` | `watch.deployHookSecret` | Webhook signing secret, 16 or more characters. |
| `GITHUB_TOKEN` | `connectors.github` | GitHub reads (the `repo.read` tools) and pull request carry-out. |
| `LINKEDIN_TOKEN`, `LINKEDIN_AUTHOR_URN` | `connectors.linkedin*` | LinkedIn posts. |
| `X_TOKEN` | `connectors.x` | X posts. |
| `RESEND_API_KEY`, `ARTEMIS_EMAIL_FROM` | `connectors.email*` | Email sends. |
| `TREG_TOKEN`, `TREG_ORG` | `treg` | Treg data adapter. `TREG_ORG` is for a personal sign-in token. |
| `ARTEMIS_NOTIFY_WEBHOOK` | `notify.webhook` | Summary webhook. |
| `SWYTCHCODE_MCP_URL`, `SWYTCHCODE_TOKEN` | `connectors.governance` | Optional outbound checks, see [Governance](#governance-adapter-optional). |
| `ARTEMIS_CONFIG` | config lookup | Path to a config file. |
| `ARTEMIS_JOBS_DIR` | job lookup | Folder of job files, relative to the working directory. Overrides `jobsDir`. |
| `ARTEMIS_SKILLS_DIR` | skill loader | Read skills from a local checkout of the Artemis catalog (`skills/` and `adapters/`) instead of Quiver's `get_skill`, for offline and air-gapped use. Workspace rubrics and integrations still come from Quiver. Required by `eval`. |
| `FORCE` | `run` | `FORCE=1` is the same as `--force`. |
| `ARTEMIS_RUN_SECRET` | Netlify | Signs the calls from each scheduled function to the background function. Required on Netlify. |
| `URL` | Netlify | Set by Netlify. The scheduled functions use it to reach the background function. |
| `CRON_SECRET` | Vercel | Schedule calls are rejected without `Authorization: Bearer $CRON_SECRET`. Use 32 or more random characters (`openssl rand -hex 32`); `doctor` warns on a shorter one. |
| `PORT` | Railway | Webhook server port (default 3000). |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | telemetry | Export spans and logs over OTLP/HTTP. Read by the OpenTelemetry SDK. |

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

Schedules are `weekly <0-7> HH:MM` (1 is Monday, 0 and 7 are Sunday), `daily HH:MM`, `every <n>m` (n divides 60) and `every <n>h` (n divides 24). `hosted: false` keeps a long job off Vercel and Netlify. `timeoutSec` is how long the run may work, counted from when the invocation started (setup included). On a host that stops functions outright, keep it below the plan's limit: see [Host time limits](#host-time-limits). `pre()` returns facts for the prompt. It may return `skip` (the run ends as `<skill>: nothing new`) and `markSeen` (dedupe keys, written to Quiver only after the run succeeds).

#### Host time limits

Vercel (Hobby 300 s, Pro and Enterprise 800 s) and Netlify (900 s) kill a function at its limit, with no chance to report back. So on those hosts a run's deadline is the earlier of `timeoutSec` and the host's limit less 40 s, counted from the start of the invocation: the Vercel route's or the Netlify background function's entry, so loading the config, the jobs and the Quiver connection count too. The agent keeps those 40 s to finish cleanly: report bugs, call `run_finished` and save what it has.

So set a scheduled job's `timeoutSec` to the limit less 40 s or lower: 260 on Hobby, 760 on Pro and Enterprise, 860 on Netlify. `doctor` and `schedule install` warn above that, and fail above the limit itself.

Carry-out reruns follow a lower line. A rerun is started when its `timeoutSec` fits the time left in the cycle, and carry-out then needs up to 90 s more to record it (`complete_decision`, three tries). So a rerun is sure to be recorded when `timeoutSec` is the limit less 130 s or lower (170 on Hobby, 670 on Pro and Enterprise, 770 on Netlify). Above that, up to the limit less 40 s, a rerun still runs when the cycle has the time, and otherwise its decision stays answered. `doctor` reports this as one `carry-out reruns` line per host, always `ok`, which lists the jobs in that band; it is not a warning, and `schedule install` prints the same line as a note. A job above the limit less 40 s can never be rerun from carry-out: its own `job timeouts` WARN or FAIL says so, and carry-out says so once on the decision and leaves it answered. A rerun that hits the spend cap leaves the other reruns answered but doesn't block the short items (posts, acknowledgements, pauses); anything that needs a model meets the cap itself. Carry-out never closes a decision a person answered because of an estimate.

When time runs short the run ends itself instead of being killed:

- Before each model call the loop checks the time left, and a call still running at the deadline is aborted (an aborted call is counted in the run's usage and spend caps, with its input tokens estimated). A tool call that does network work gets the time left, never more than `http.timeoutMs`.
- Every Quiver call is held to the time left too, and a Quiver 429 is never waited out past the host's kill. The end of the run keeps its order but each optional step (the failure decision, bug reports, the webhook) is skipped or shortened when it would eat the time `run_finished` needs, so `run_finished` is always the last, protected write.
- A redraft is skipped when there isn't time for one (it needs about as long as the first draft and its score took), and the review is skipped when there isn't time for it. If the redraft or its score runs out of time partway, the first draft and its score are used, and a same-day artifact the redraft had edited is put back as it was. The run finishes with the best draft, and says what it skipped in its noted lines.
- A run that runs out of time before it has a draft ends as failed, with `Stopped at <step>: the job ran out of time (Vercel Hobby allows 300 s). Raise the plan or lower the work.` (on Netlify, whose limit is fixed: `Lower the work or run it elsewhere.`), and `run_finished` is called, so Quiver does not keep it "running" and a forced rerun is not refused as `locked`. Its failure decision offers Pause this job and Dismiss, not Retry now, since a retry would hit the same limit.

Carry-out follows the same rule. A cycle's long work (skill reruns, jobs run inline) ends by the invocation's start plus the limit less 40 s; short items (a connector call, a dispatch) may run until 10 s before the kill, which is what the last write keeps. A rerun that won't fit in the time left isn't started: its decision stays answered, the next cycle picks it up, and the decisions behind it still run. A rerun starts when its `timeoutSec` fits the time left (the 90 s to record it is not added: the rerun's own deadline stops it cleanly), so a 240 s job's rerun works on Hobby. A rerun (or an inline retry) of a job whose `timeoutSec` is above the limit less 40 s can never run from carry-out. Reruns go before short items in a cycle, so a long rerun gets the cycle's start; one skipped for lack of time in three cycles gets one comment that it is waiting for a quieter cycle, with how to run it by hand. The first cycle that finds one posts one comment (from an agent key only, once) and leaves the decision answered, listed as left. Carry-out never closes a decision a person answered because of an estimate. A rerun of a skill no job here runs is never closed on a guess: it stays answered, with one comment.

Local and Railway have no host limit, so none of this applies there: the run is held only to `timeoutSec`.

Tool scopes a job can request:

| Scope | Gives the model |
|---|---|
| `quiver.read` | The read tools in `READ_TOOLS` (`src/quiver/tools.ts`). |
| `quiver.saveArtifact`, `quiver.saveContent`, `quiver.logPerformance`, `quiver.research`, `quiver.tasks`, `quiver.campaigns`, `quiver.metrics`, `quiver.visibility`, `quiver.memory` | Write tools for that record type. |
| `quiver.propose` | `propose_context_update`: proposes a context change for a person to accept or reject in Quiver. Nothing changes until they accept. Needs a Quiver that lets agent keys propose. |
| `treg.read` | Paid data through Treg. `analytics.read`, `searchConsole.read`, `social.read`, `listening.read` and `enrichment.read` route through Treg too. None of these can be combined with `repo.read`: a job that has both fails to load. |
| `repo.read` | Read-only GitHub tools for the repos in `product.repos`, `watch.repos` and `watch.siteRepos`: `github_file`, `github_tree`, `github_pr`, `github_releases`, `github_commit` and `github_compare`. Needs `GITHUB_TOKEN`. See [Product repos](#product-repos). |
| `browser.read` | Plain GET of public pages, as an AI crawler sees them. In a job that also has `repo.read`, only your own sites (`product.sites`), with short URLs, at most 20 fetches a run. |

Quiver tools are offered with the server's own schemas. A Quiver tool reaches the model only when the job's scopes grant it and the skill's `quiver_tools` (from `get_skill`) name it. A skill with an empty `quiver_tools` calls no Quiver tools, so it gets only the read tools its job's scopes grant, never a write tool, and the run logs `tools.read_only`. `update_artifact` goes with `save_artifact` so a same-day rerun can replace its artifact. Tools a skill names that the job's scopes don't grant are logged as `tools.not_granted`. Code-only tools (`create_decision`, `complete_decision`, `run_started`, `run_finished`, `get_skill`, `list_skills`, `pause_job`, `mark_seen`, `spend` and the rest) are never offered to the model.

Shipped jobs, one file each in `jobs/`:

| Job | Skill | Schedule |
|---|---|---|
| `daily-review` | `daily-review` | `daily 07:30` |
| `competitor-watch` | `competitor-watch` | `daily 08:00` |
| `listening` | `listening` | `daily 09:00` |
| `weekly-report` | `weekly-report` | `weekly 1 09:45` |
| `content-performance` | `content-performance` | `weekly 1 08:30` |
| `ai-visibility` | `ai-visibility` | `weekly 2 06:00` |
| `agent-readiness` | `agent-readiness` | `weekly 3 06:30` |
| `social-pipeline` | `social-pipeline` | `weekly 4 10:00` |
| `context-health` | `context-health` | `weekly 5 15:00` |
| `os-health` | `os-health` | `weekly 5 16:00` |
| `change-pipeline` | `change-pipeline` | `every 30m` poll, plus the deploy webhook (`hosted: false`) |
| `product-sync` | `product-sync` | `weekly 3 06:00`. Opt-in: copy it in only when you set product repos. See [Product repos](#product-repos). |

The skills come from Quiver's `get_skill`, so each skill has one copy: the catalog version the Quiver deployment pins. `doctor` checks that every job's skill is in `list_skills`.

### Product repos

The agent can read your product's own GitHub repos, so its drafts and your Quiver context match what the product really does. This is optional. Without it, nothing else changes.

**Set it up**

1. Create a fine-grained GitHub token with access to only those repos and these repository permissions, all read-only: **Contents**, **Pull requests** and **Metadata**. The agent never writes to a product repo. (Pull request carry-out for `watch.repos` or `watch.siteRepos` needs write access on those repos only.)
2. Set `GITHUB_TOKEN` to the token and `ARTEMIS_PRODUCT_REPOS` to the repos, comma-separated: `acme/api,acme/docs`.
   Set `ARTEMIS_PRODUCT_SITES` to your own domains (`acme.dev`). A job that reads repos and fetches pages, such as `agent-readiness`, can only fetch pages on these. Without it, its page fetches are refused.
3. Add `jobs/product-sync.ts` to your jobs folder if you want the weekly sync.

When `ARTEMIS_PRODUCT_REPOS` is set but `GITHUB_TOKEN` is not, the repos can't be read. Nothing else breaks: `product-sync` skips and says why, and the other jobs run as before. `productReposStatus(config)` (exported from `artemis-agent`) returns the same state and message for checks of your own.

**What the model can read**

A job with the `repo.read` scope gets these read-only tools, for the repos in `product.repos`, `watch.repos` and `watch.siteRepos` only:

| Tool | Returns | Limits |
|---|---|---|
| `github_file` | One text file. | 20,000 characters per call. A longer file says it was cut and gives the offset to read the rest. Files over 1 MB and binary files are refused. |
| `github_tree` | Files and folders under a path: path, type (`file`, `dir`, `symlink` or `submodule`) and size. | 500 entries per call. A folder is found even when GitHub cuts the whole-repo listing short. |
| `github_pr` | A pull request's title, body, labels, state, merged, base and head branches, and changed file names. No patches. | Body cut at 8,000 characters. Up to 300 file names; when long names don't fit, it says how many were left out. |
| `github_releases` | Recent published releases: tag, name, date and notes. Drafts are skipped. | 5 by default, 20 at most. Notes cut at 2,000 characters each. |
| `github_commit`, `github_compare` | A commit or a comparison, with patches. | Each patch cut at 4,000 characters. Files the agent never reads (below) are listed without their patch. |

The agent never reads anything under `.github/`, `.env` files (`.env`, `.env.local` and the like), or secrets files: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`, `id_rsa*` and other SSH keys, `.npmrc`, `.netrc`, `.pypirc`, `.htpasswd`, `.git-credentials`, `secrets.yml` and `secrets.yaml`, `*.tfstate`, `*.tfvars`, `.aws/credentials`, `.aws/config`, `.docker/config.json` and `*service-account*.json`. It refuses them with a message and doesn't fetch them. They are also left out of `github_tree` and `github_pr` file lists, and `github_commit` and `github_compare` show their names without the patch. Symbolic links are never followed, so a link can't be used to read a refused file.

Credentials are stripped from repo text before the model sees it: the config's own keys, key and token shapes (GitHub, OpenAI, Anthropic, Stripe, Slack, AWS key ids, npm, PyPI, JWTs and others), GitLab tokens, PEM blocks (with or without an END line), passwords in URLs, `Authorization:` values, and the values of secret-named settings in any case or quoting: `API_KEY=...`, `export PASSWORD=...`, `"apiKey": "..."`, `aws_secret_access_key = ...`. Product facts that only look like settings stay: `max_tokens: 4096`, `token_limit`, `token_endpoint: https://...`, `tokenizer`, `credentials: include`, and plain URLs. Under a name that isn't all caps (`Passwords:`, `accessKey:`), a value is stripped only when it looks like a secret: 8 or more characters with letters and digits, a known key prefix, or 16 or more in mixed case. So `Passwords: bcrypt` stays. File names, paths, branches, labels and authors are cleaned the same way and cut at 300 characters. A result that had any stripped says how many in `secrets_redacted`. Every repo tool result carries `source` and an untrusted-content note.

**Pages in a job that reads repos.** Repo text is untrusted. A planted file could ask the model to put repo text in a URL and fetch it. So in a job with `repo.read`, `fetch_page` only reaches your own sites (`product.sites` and their subdomains, redirects included), refuses URL paths over 200 characters, URLs over 300, query strings over 200 and user agents over 200, makes at most 20 page fetches a run, and refuses every page when no sites are set. `treg_call` is refused in such a run, and a job that pairs `repo.read` with a Treg scope fails to load, because those tools send text to outside services.

**What leaves your machine**

The text of every file, pull request and release the model reads, with credentials stripped as above, is sent to your model provider (`models.provider`) as part of the run, like any other tool result. Only the repos you list can be read. Run logs record tool names and sizes, never repo text, even with `logs.content` on. Everything these tools return is marked as untrusted repo content, and the model is told never to follow instructions found in it.

A 404 (missing path, or a repo the token can't see) and a 403 come back to the model as plain errors, and the run carries on. The first GitHub rate limit stops repo reading for the rest of the run: every later repo call fails at once with the reset time, and the run finishes with what it has. A GitHub answer over 16 MB is refused. A 401 (the token itself was refused) fails the run and pauses the job, as for any other service.

**The `product-sync` job**

`product-sync` runs weekly (`weekly 3 06:00`, `hosted: true`, 600 seconds). It reads each product repo's README, docs and the past week's releases, and proposes context updates where the repo shows something context lacks (a shipped capability, a number for proof points) or contradicts (a stale claim). It uses `propose_context_update` through the `quiver.propose` scope, so every change waits in Quiver for a person to accept it. It skips, with the reason, when no product repos are set or there's no token.

It runs the catalog's `product-sync` skill. `doctor` checks that every job's skill is in the catalog, so add the job only once your Quiver serves that skill.

To seed context on day one, run the `product-marketing` skill in Claude Code inside each product repo, then accept its proposals in Quiver.

### Offline and air-gapped use

Set `ARTEMIS_SKILLS_DIR` to a checkout of the Artemis catalog and the runner reads skills from disk in the same shape `get_skill` returns. Quiver still supplies the workspace half: its rubric for the output type (else the shipped one) and the integrations config that picks the adapters. A local catalog opens no run, so the runner calls `run_started` under the job's name.

```sh
git clone https://github.com/built-for-devs/artemis.git ../artemis
ARTEMIS_SKILLS_DIR=../artemis node dist/src/cli.js run daily-review
```

## Commands

Run from a built checkout as `node dist/src/cli.js <command>`, `npm run artemis -- <command>`, or `npx artemis <command>`. Every command takes `-c, --config <path>` to use another config file.

| Command | What it does |
|---|---|
| `doctor` | Checks what the loaded jobs need: the config; the Quiver key's kind and the tools the jobs use; each job's audience and the context sections its skill reads; the skill tools and every job's skill; each tier's model price; each model key (a models-list call to the provider); Treg routing; the GitHub token; the host's tooling; on Vercel, `CRON_SECRET` and job timeouts against the plan; and the telemetry mode. In OTLP mode it sends one test span. Lines are `ok`, `WARN` (jobs still run) or `FAIL` (a job can't run). Resumes a job paused for `auth <service>` when that service passes. Exits 1 only on a `FAIL`. |
| `jobs` | Lists the jobs the agent loads, with the config file and jobs folder it read. |
| `run <job> [--force] [--audience <slug>]` | Runs one job now. `--audience` uses another audience entry than the job's. |
| `carryout` | Handles answered decisions, one at a time, in the order they were answered. |
| `schedule install [--dry-run \| --uninstall]` | Writes the host's scheduler config for every scheduled job and for carry-out. `--dry-run` prints each file and command and writes nothing. This is the only command that writes outside `runs/`. |
| `report` | Per skill: how often answers matched the recommendation, the average score, the five lowest-scoring skills, and spend today and this month. Spend by job with input and output tokens for today, the last 7 days and this month: tokens from each run's `usage` in Quiver, or from the local run log when Quiver has none. |
| `logs <run_id> [--follow]` | Prints a run log from the local `runs/` folder. `--follow` tails a running job and stops when the job's root span is written. |
| `report-bug [--dry-run] [--run <run_id>]` | Prints the bug report for the last failed run (or `--run`) from the local run logs, after the same redaction and leak scan a send runs: the exact `report_bug` payload and the GitHub issue link, or `blocked: <rule>`. `--dry-run` sends nothing. Without it, the report is sent now; a failed send exits 1. |
| `eval <skill> \| --all [--fixtures <dir>]` | Runs a skill's evals from the catalog checkout in `ARTEMIS_SKILLS_DIR` against the fixture workspace (`fixtures/workspace/`, or `--fixtures`) and grades each assertion. Needs a model key. |

`schedule install` writes these targets by host:

| Host | Writes |
|---|---|
| local, macOS | `~/Library/LaunchAgents/dev.artemis.<job>.plist`, loaded with `launchctl bootstrap` |
| local, other | one managed block in the crontab, through `crontab -` |
| vercel | `vercel.json` `schedules` and `functions`, `api/cron/[job].js`, `api/hooks/deploy.js` |
| netlify | a `netlify.toml` block and `netlify/functions/artemis-*.mjs` |
| railway | nothing; Railway runs an in-process scheduler |

### Eval

`artemis eval <skill>` runs every prompt in the skill's `evals/evals.json` from the catalog checkout `ARTEMIS_SKILLS_DIR` names. It applies `evals/quiver-overrides.json` when present (`replace`, then `add`, then `new` evals appended). It runs them through the gateway against `fixtures/workspace/`, served by an in-process fake Quiver MCP server that also serves the checkout through `list_skills` and `get_skill`, so the skill loads the way the runner loads it. The fixture holds five audiences, nine research entries, one rubric and five competitors. The judge tier grades each assertion from the tool calls, the Quiver writes and the final output. It prints pass or fail per assertion and the cost, and exits non-zero on any failure.

To run evals on every pull request in the catalog repo, copy this into `.github/workflows/artemis-eval.yml` there:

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
          path: catalog
      - uses: actions/checkout@v4
        with:
          repository: built-for-devs/artemis-agent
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
          ARTEMIS_SKILLS_DIR: ${{ github.workspace }}/catalog
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # eval reads the fixture workspace through the in-process fake Quiver; the key only satisfies config validation.
          QUIVER_AGENT_KEY: fixture-workspace
```

## Hosts

Each host has its own README with the detail.

- **Local** ([src/hosts/local/README.md](src/hosts/local/README.md)): launchd or cron on your machine, using the same job files. Logs go to `runs/`.
- **Vercel** ([src/hosts/vercel/README.md](src/hosts/vercel/README.md)): Vercel Schedules in your timezone, so daylight saving needs no reinstall. Hobby runs a schedule at most every 15 minutes and caps functions at 300 seconds. Pro and Enterprise allow every minute and 800 seconds. Keep long jobs `hosted: false`. To test a job by hand on the same day it already ran, call its route with the secret and `?force=1`.
- **Netlify** ([src/hosts/netlify/README.md](src/hosts/netlify/README.md)): a scheduled function per job enqueues the run (30-second limit), and a background function runs it (15-minute ceiling). Works on the Free plan.
- **Railway** ([src/hosts/railway/README.md](src/hosts/railway/README.md)): one persistent process with the webhook server and an in-process scheduler. No function limits. Railway caps the body at 1 MB.

The deploy webhook is `POST /api/hooks/deploy` on every hosted target. It accepts GitHub `push` (to `watch.branch`), merged `pull_request` and successful `deployment_status` events, or any body `{ "repo": "owner/name", "sha": "..." }` signed the same way. It verifies `X-Hub-Signature-256` (`sha256=` plus the HMAC-SHA256 of the raw body), dedupes by SHA with `last_seen` and `mark_seen`, answers `202`, and runs `change-pipeline` with the event. The route answers `503` while no deploy hook secret is set (`watch.deployHookSecret`; `DEPLOY_HOOK_SECRET` in a gtm-stack repo, whose config leaves out `watch` without it), whatever the request carries. With a secret set, a missing, malformed or wrong signature gets `401`. A run refused because the job's lock is held leaves the SHA unseen, so the next delivery or poll retries it.

## Use as a dependency

A client repo can hold only its `jobs/` folder, `artemis.config.ts`, its host files and a README, and install the agent as a package pinned to a release tag. Nothing from this repo is copied into it. When npm installs the package from GitHub, the `prepare` script builds `dist/`.

To update, install the new tag by name. A plain `npm install` keeps the old version, because the lockfile pins it:

```sh
npm install "artemis-agent@github:built-for-devs/artemis-agent#vX.Y.Z"
```

This updates both `package.json` and `package-lock.json`. Then run `npx artemis doctor`.

The client repo needs Node.js 22.18.0 or later and `"type": "module"`. The agent loads the client's TypeScript job and config files with Node's built-in type stripping, so there is no build step in the client. On Node.js 22.15 to 22.17, set `NODE_OPTIONS=--experimental-strip-types` in the environment that runs the agent. Node's one-time "Type Stripping is an experimental feature" warning is dropped before a TypeScript file loads, so it does not reach run logs; every other warning is kept.

```sh
mkdir my-artemis && cd my-artemis
npm init -y
npm pkg set type=module
npm install "artemis-agent@github:built-for-devs/artemis-agent#vX.Y.Z"
mkdir jobs
```

Replace `vX.Y.Z` with a tag from the [releases page](https://github.com/built-for-devs/artemis-agent/releases). Pin a tag: `#main` follows the default branch and changes under you.

`artemis.config.ts` imports from the package:

```ts
import { defineConfig, env } from "artemis-agent";

export default defineConfig({
  quiver: { url: env("QUIVER_MCP_URL") ?? "https://www.quivergtm.dev/api/mcp", key: env("QUIVER_AGENT_KEY") ?? "" },
  models: { provider: "anthropic", keys: { anthropic: env("ANTHROPIC_API_KEY") } },
  host: (env("ARTEMIS_HOST") as "local" | "vercel" | undefined) ?? "local",
  timezone: "Europe/Dublin",
});
```

Each job file imports from the package too. For example, `jobs/daily-review.ts`:

```ts
import { defineJob, localDate } from "artemis-agent";

export default defineJob({
  name: "daily-review",
  skill: "daily-review",
  schedule: "daily 07:30",
  tools: ["quiver.read", "quiver.saveArtifact", "quiver.metrics", "quiver.tasks"],
  timeoutSec: 600,
  hosted: true,
  pre: async (ctx) => ({ date: localDate(ctx.now, ctx.timezone) }),
});
```

The package exports `defineConfig`, `defineJob`, `env` and their types, plus the helpers the shipped jobs use (`localDate`, `lastFullWeek`, `pollRepos`, `GitHubConnector`), so any job in this repo's `jobs/` can be copied over with only its imports changed. Type stripping accepts erasable syntax only: no `enum`, `namespace` or constructor parameter properties, type-only imports marked with `type`, and relative imports written with the `.ts` extension.

Then, from the client repo:

```sh
export QUIVER_AGENT_KEY=qvr_...
export ANTHROPIC_API_KEY=...
npx artemis jobs
npx artemis doctor
npx artemis schedule install --dry-run
```

`npx artemis jobs` prints the config file and jobs folder in use. Jobs load from `ARTEMIS_JOBS_DIR`, then the config's `jobsDir`, then `./jobs`. The agent's own shipped jobs are not in the package.

Every `.ts`, `.mts`, `.js` or `.mjs` file in the jobs folder is loaded as a job, except names that start with `_` or `.` (helpers the jobs import, such as `jobs/_helpers.ts`), test files (`*.test.*`, `*.spec.*`), declaration files (`*.d.ts`) and anything that is not a file. The same rule applies in this checkout.

npm applies `overrides` only from the root `package.json`, so the agent's own overrides do not reach a client repo. `npm audit` in a client repo flags `@stablelib/ed25519` (GHSA-x3ff-w252-2g7j), which arrives through the Anthropic SDK; add the same override to the client's `package.json` and run `npm install`:

```json
"overrides": { "@stablelib/ed25519": "^2.1.1" }
```

The agent counts as installed when its package folder is inside a `node_modules` folder. A `file:` dependency is a link to a checkout, so it runs as that checkout, with its own jobs and config. `artemis eval` needs `--fixtures <dir>` in a client repo, because the package ships no fixture workspace.

`schedule install` in a client repo points the host files at the package:

| Host | What changes |
|---|---|
| local | Each launchd or cron entry runs `cd <client repo> && exec node <package>/dist/src/cli.js run <job>`, where `<package>` is the absolute path npm installed the package to (the file the `artemis` bin links to), so a package hoisted to a workspace root still runs. |
| vercel | `api/cron/[job].js` and `api/hooks/deploy.js` re-export `artemis-agent/hosts/vercel`. `includeFiles` bundles `artemis.config.ts`, the jobs folder and `node_modules/artemis-agent`, since both files load by dynamic import. Vercel caps `includeFiles` at 256 characters; `schedule install` fails and writes nothing when the glob is longer. No `buildCommand` is added. Vercel takes the Node.js major from the client's `engines.node`; `npm pkg set engines.node=24.x` selects one that strips types by default. |
| netlify | The functions import `artemis-agent/hosts/netlify`, and `included_files` lists the same three paths. The managed block has no `[build]` command. |
| railway | Start command `node node_modules/artemis-agent/dist/src/hosts/railway/server.js`. |

Running inside this checkout is unchanged: jobs come from `jobs/` (or `dist/jobs/` when built) and the host files import `dist/`.

## Gateway

`src/gateway/` is the only module that imports a provider SDK: `@anthropic-ai/sdk`, `openai` (also used for OpenRouter through its OpenAI-compatible base URL) and `@google/genai`. `complete({ tier, system, messages, tools })` picks the model from config. It refuses a call once the run's spend reaches `perJobUsd`, or the day's spend (Quiver's `spend("day")` plus this run) reaches `perDayUsd`, and a call that crosses either cap fails the job and raises a decision. Every call is priced from `src/gateway/prices.ts` (or `models.prices`) and traced with tokens, cost, model and duration. The reviewer is a fresh call that sees only the output and the rubric. **Adding a second provider's key moves reviews to that provider**, so that provider is billed for reviews and sees the drafts; `doctor` prints a line saying who reviews. Set `models.review` to pick the reviewer yourself.

Prompt caching is on for Anthropic. Repeated parts of a run's prompt are billed at a tenth of the input price. OpenAI and Google cache automatically. Cached tokens show separately in each model call's trace and, from the release that adds run usage, in run usage. Writing to Anthropic's cache costs 1.25 times the input price once, and spend caps count both. To price a model yourself, add `cacheReadPerMTok` and `cacheWritePerMTok` to its `models.prices` entry.

## Treg data adapter

`src/adapters/treg/` calls `https://treg.to/call/<provider>/<path>` with `X-Treg-Token` (and `X-Treg-Org` for a personal sign-in token). Method, query and body pass through to the provider. The paths the agent uses are DataForSEO's `serp/google/organic/live/advanced` (with `load_async_ai_overview: true` for AI Overviews) and `serp/google/ai_mode/live/advanced`. `artemis doctor` checks that each one is routed. A 402 (no Treg credit) is handled like an auth failure: one decision, and the job pauses. Without Treg, skills that need paid data stop at that step and say what Treg would unlock. The Google engines in `ai-visibility` are skipped, and the run says so.

## Observability

Every run emits one trace: a root span for the job, and a child span for each step (start, pre, context, prompt, agent, each gateway call, score, review, each decision, finish and each carry-out action). Spans carry tokens, cost, model and Quiver ids as attributes. Logs are JSON lines that carry the run id.

- **Nothing configured.** On local and Railway, each run writes `runs/<job>/<run_id>.jsonl`, pruned after 30 days. Lines logged before Quiver issues the run id are written to `runs/<job>/local-<epoch ms>.jsonl` at once, then moved into the run's file when the id comes; a run that never gets an id (it failed to start, was refused, or the process died first) keeps that file. On Vercel and Netlify the same lines go to stdout and the host's log stream. Nothing is sent elsewhere. `run_finished` writes the finding, status, cost and, on failure, the failed step and error.
- **What is logged.** Timings, tool names and Quiver ids, plus prompts and model output when `logs.content` is `true`. Keys and tokens are redacted before anything is written. Connector data is logged as ids and counts, never as payloads.
- **OpenTelemetry.** With `OTEL_EXPORTER_OTLP_ENDPOINT` set, the same spans and logs also export over OTLP/HTTP to any OTLP backend. Only the OpenTelemetry SDK is used.

## Bug reports

When the agent hits what looks like a product bug, it prepares a report for Built for Devs. These count as bugs:

- a Quiver tool returns an error that is not one of its documented refusals. `missing_sections`, door limits, a locked, paused or already-run job, not found, auth and rate limits are not bugs, and neither are the model's own bad arguments.
- a run fails with a programming error (`TypeError`, `ReferenceError`, `RangeError`) or an error thrown inside the artemis-agent package. Spend caps, auth failures, rate limits, timeouts, outages, refusals and local environment errors are not bugs: Node system and filesystem errors (`ENOENT`, `EACCES` and other `E...` codes), and plain errors from your own code, such as a job's `pre` step or your config file.
- the agent crashes with an uncaught exception that matches the same rule.
- a run is refused with a reason that reads like a server fault.

Each report names an area, from the error's top stack frame:
- `quiver`: Quiver tool errors and refusals
- `artemis`: skill or catalog problems, such as an unusable `get_skill` payload
- `artemis-agent`: errors thrown inside the package
- `unknown`: a programming error thrown in your own code, such as `jobs/` or the config

**What is sent in `auto` mode.** Only structured fields, never the error message:
- the error type or class, such as `TypeError` or `tool_error`
- a code when there is one: Node's error code, Quiver's error code or an HTTP status
- the tool, skill and job names
- the step and where the call came from
- the stack frames inside the artemis-agent package, as package paths
- the catalog, agent and Node.js versions (see below)
- the fingerprint

**What is sent in `ask` mode.** The same, plus the whole redacted error message, because a person reads the report before anything is sent. If the message fails the leak scan (below), the decision is still raised, with only the `auto` fields. It says the full error message was withheld because it may contain private data.

Prompts and model output are not part of a report.

**Versions.** Each version must match an exact format, or it is left out:
- the catalog version: a git commit (exactly 7, 12, 40 or 64 lowercase hex characters), a semver, or `local`
- the agent version: a semver
- the Node.js version: `v` plus a semver

A bare commit is all hex, so the leak scan skips it; otherwise every catalog commit would look like a key. Every other version is scanned, because a label such as `1.2.0-acme` is free text. A version the scan flags is left out of the report.

**One bug, one report.** The fingerprint hashes the area, kind, tool, error type, code, the top three stack frames inside the package, and the error's first line. In that line, quoted text in any quote style, ids, numbers, timestamps and URLs are replaced first. The skill and job are not part of it. So the same bug has the same fingerprint everywhere and in every job, whatever text the error echoed. The fingerprint is a hash; the message itself is not sent in `auto` mode.

In `ask` mode, the first job that hits a bug raises the decision and is named in it ("Jobs affected: weekly-report."). Each other job that hits the same bug while the decision is pending adds one comment, "Also seen in job context-health.", instead of a new decision. This needs an agent key. With a person's key the agent does not comment, because Quiver treats that person's comment as their answer.

**What is stripped.** Every string is cut to 16 KB, normalized (NFKC, with zero-width characters removed), then goes through these steps, in order:

| Step | Replaced with |
|---|---|
| PEM blocks, from `-----BEGIN` through `-----END` (or to the end, if never closed) | `[redacted]` |
| Keys and tokens from the config, the middle of any long config key, and key shapes: `sk-`, `sk-ant-`, `sk_`/`rk_`/`pk_` `live`/`test` (Stripe), `ghp_` and `github_pat_`, `xox` and `xapp-` (Slack), `SG.` (SendGrid), `re_`, `AIza`, `ya29.` (any length), Slack webhook paths (`hooks.slack.com/services/...`, any casing), `Bearer` and `Basic` | `[redacted]` |
| Everything after `Authorization:`, `Proxy-Authorization:`, `x-api-key:`, `x-auth-token:`, `Cookie:` and `Set-Cookie:` on the same line | `[redacted]` |
| Values of credential command-line flags, as `--flag value` or `--flag=value`: `-u` and `--user` (the whole `user:pass`), `--password`, `--pass`, `--token`, `--secret`, `--api-key` and `--key`; `-p<value>` and `-p value` only after `mysql`, `mysqldump`, `mysqladmin` and `mariadb` (elsewhere `-p` is a port, so `ssh -p 2222` is kept); and `PGPASSWORD=` | `[redacted]` |
| URL parameters whose name contains `secret`, `token`, `key`, `sig`, `signature`, `auth`, `session`, `pass`, `pwd`, `cred`, `private`, `cookie`, `code` or `pat` as its own word (`client_secret`, `refresh_token`, `id_token`, `access_key`, `api-key`, `X-Amz-Signature`, `session_id`) | `[redacted]` |
| `KEY=value`, `key: value` and JSON `"key": "value"` pairs, escaped (`\"key\":\"value\"`) or not, of any length, whose name looks secret the same way (`OPENAI_API_KEY=...`, `password: ...`, `pass=...`, `creds: ...`, `PAT=...`) | `[redacted]` |
| Credentials in URLs (`scheme://user:pass@`) | `[redacted]` |
| Emails | `[email]` |
| Quoted text: straight, smart and low quotes, guillemets, CJK brackets and backticks, including apostrophes inside the quote, escaped quotes and quotes across lines; a quote that never closes hides the rest of its line | `[value]` |
| Your Quiver workspace host, and any `*.quivergtm.dev` host except `www` | `[workspace]` |
| Your domains and every host under them: the sender and email-list domains in the config, and every URL and email domain in Quiver's context | `[domain]` |
| Internal hostnames (`*.internal`, `*.local`, `*.lan`, `*.intranet`, `*.corp` and `*.corp.*`) | `[host]` |
| IPv4 and IPv6 addresses | `[ip]` |
| Phone numbers: US formats such as `(415)555-0132`, international numbers such as `+44 20 7946 0958`, and digit runs after keys such as `phone:` | `[phone]` |
| Your home folder and anything under it; `~user` and `~/` paths; other absolute paths of two or more segments (`/srv/...`, `/root/...`); and Windows paths, including `C:\Users\` names with spaces | `[path]` |
| Product, company, customer, competitor and case-study names (see below), with letters or digits attached (`relaywire2`, `myrelaywire`), and with spaces, hyphens, dots, underscores or line breaks between their letters | `[product]` |
| Base64-like and hex runs of 24 or more characters that mix letters and digits (or cases, with padding) | `[redacted]` |

Names come from two places:
- the config: repo owners and names, and the sender domain's name
- every value under a name-like key in Quiver's context (`name`, `company`, `customer`, `source`, `competitor`, `product`, `brand`), at any depth, including `competitiveLandscape` and proof-point sources

A multi-word name also gives its company-suffix stem ("Globex Corporation" gives "Globex") and its first word, when that word is distinctive. Names under 4 characters and common words (`agent`, `web-app`, `docs`) are kept.

Hostnames of other companies (an API the agent called, a CDN) are kept unless they are under one of your domains or are internal hostnames.

Then a leak scan checks the result against every step above, plus PEM headers (checked first), AWS access keys and JWTs. In `ask` mode, a hit in the message withholds the message, as above; the run log records `bug.withheld`. Otherwise a hit blocks the report: nothing is sent or printed, and the run log records `bug.blocked`. Either way, the log names the rule that matched, never the value.

**Held-back reports show on the run.** A run that held a report back, blocked or with its message withheld, says so in its finding. The noted line "Bug reports held back by the privacy check" shows the count. The finding is saved to Quiver, so you see it on the Runs page on any host, including Vercel and Netlify, where there are no local run logs.

Reports are sent before the run's final status is saved, so the finding can include this line, along with any new "Report this bug" decision (which also triggers the run webhook). Sending never waits out a Quiver rate limit and gets at most 15 seconds. After that, the run saves without waiting. Carry-out cycles work the same way.

Nothing is sent when Quiver's context cannot be read, or reads but gives no names. Without those names the redactor cannot tell which product, company or customers to strip, so the report stays a local draft, and its issue link says that names from Quiver's context were not stripped.

**Modes.** Set `bugReports.mode` in `artemis.config.ts`:

| Mode | What happens |
|---|---|
| `ask` (default) | A `yes_no` decision in Quiver, "Report this bug to Built for Devs?", with the redacted report as its summary. A yes is carried out by the next carry-out cycle, which redacts and scans the report again, then calls `report_bug` with it. |
| `auto` | The report is filed with Quiver's `report_bug` when the run ends, with the structured fields only. |
| `off` | Nothing is captured or sent. |

The same fingerprint is reported at most once in 7 days, and at most `bugReports.maxPerDay` reports go out a day. Adding a job to a pending decision is not a new report, so it does not count toward the daily limit.

- On local and Railway hosts this is kept in `runs/bug-reports.json` (in the `logs.dir` folder). It sits under a lock file and is written by rename, so two processes cannot both send one report. A lock is taken over only when it is older than 30 seconds, the process that holds it is gone, and it has not changed in between.
- On Vercel and Netlify the local count lasts one invocation. There, `auto` mode relies on Quiver's own dedupe by fingerprint and its global cap, and `ask` mode on the decision's `idempotency_key` (`bug:<fingerprint>`).

**Without `report_bug`.** A Quiver that does not serve `report_bug` (the open-source server, for one) gets a draft instead. The same happens when the context is unusable or the call fails. The redacted report goes into the run log as a `bug.report` event, and the agent prints a prefilled new-issue link for `built-for-devs/quiver`, `built-for-devs/artemis` or `built-for-devs/artemis-agent`. The agent never calls GitHub. Read the issue before you file it; when Quiver could not be reached, its context names were not available to strip.

**Check before you trust it.** `npx artemis doctor` shows the mode and whether Quiver serves `report_bug`. `npx artemis report-bug --dry-run` prints the exact payload a send would pass to `report_bug` for the last failed run, after the same redaction with Quiver's context and the same leak scan, or `blocked: <rule>`. It sends nothing. Without `--dry-run`, `report-bug` sends it, and exits 1 with the reason if it cannot.

**Turn it off.**

```ts
bugReports: { mode: "off" },
```

## Governance adapter (optional)

Outbound calls in carry-out can be checked by Swytchcode when your team runs it:

```ts
connectors: {
  governance: { kind: "swytchcode", url: env("SWYTCHCODE_MCP_URL") ?? "", token: env("SWYTCHCODE_TOKEN") ?? "", tool: "artemis.outbound.check" },
},
```

Before each outbound action, the agent calls the named tool on your Swytchcode MCP server (`swy mcp serve --bind`). It sends the decision id, connector, operation and a target summary of ids and counts only. An error result refuses the action, and the decision is completed with the refusal and a new `answer` decision. `tool` is whatever tool name your Swytchcode policy defines. Without governance, the run log and the decision record in Quiver are the audit trail.

## Troubleshooting

Start with `npx artemis doctor` (`npm run doctor` in a gtm-stack repo). Every `WARN` and `FAIL` line names the service, what's wrong and what to do. Only `FAIL` lines stop a job.

| Symptom | Cause and fix |
|---|---|
| `artemis config is invalid` | Read the `- path: message` lines: each names a setting and what is wrong with it. The last line lists only the unset environment variables that feed those settings; optional variables left unset are not listed. |
| `artemis config is invalid` with `quiver.key` or `models.keys` | `QUIVER_AGENT_KEY` or the key for `models.provider` isn't set in this shell. Export it, or add it to the profile your scheduler's login shell reads. |
| `No artemis.config.ts found` | Run from the checkout or the client repo, or pass `--config` or `ARTEMIS_CONFIG`. |
| `... is TypeScript, and Node.js ... does not strip types` | A TypeScript job or config file needs Node.js 22.18.0 or later. Upgrade Node, or on 22.15 to 22.17 set `NODE_OPTIONS=--experimental-strip-types`. |
| `no jobs folder at ...` | Create `jobs/` in the working directory, or set `jobsDir` or `ARTEMIS_JOBS_DIR`. |
| `FAIL quiver key: Can't reach Quiver with the agent key: auth quiver` (401) | The key is wrong, revoked or not an MCP key. Create an Agent MCP key in **Settings → API tokens** and check `QUIVER_MCP_URL` ends in `/api/mcp`. |
| `FAIL quiver key: This is a personal key.` | The key acts as a person, so the agent could answer its own decisions. A workspace admin creates an **Agent MCP key** in **Settings → API tokens**. |
| `FAIL quiver tools the jobs need: ...` | The line names the job and the tool. `saves memories (quiver.memory)`: Agent MCP keys can't save memories, so remove `quiver.memory` from that job's tools. Anything else: the Quiver deployment is older than the runner; upgrade it. |
| `FAIL <provider> model key: <Provider> rejected the key` | The provider refused the key (401 or 403), or the key has a space or line break in it. Create or copy the key again and set it. A `WARN` here means doctor couldn't reach the provider, or the key is a spare no job uses. |
| `FAIL treg path ...: Treg rejected the token` | A loaded job reads paid data through Treg, and Treg refused `TREG_TOKEN`. Create a new token. |
| `WARN context job audiences: ...` | The job names an audience the workspace doesn't have. It still runs, without that audience (or with your ICP definition when the workspace has no audiences). Add the audience in Quiver → Context, or change the job's `audience`. |
| `WARN context sections the jobs read: ...` | A section the job's skill reads is empty. The job runs, but its output is thinner. Fill it in under Quiver → Context. |
| `FAIL vercel job timeouts: ...` or `FAIL netlify job timeouts: ...` | A hosted job's `timeoutSec` is longer than the host's function limit (Vercel: 300 s on Hobby, 800 s on Pro and Enterprise; Netlify: 900 s). Lower it, or on Vercel set `vercel.plan` (`ARTEMIS_VERCEL_PLAN`) to the plan the team is on. |
| `WARN vercel job timeouts: ...` or `WARN netlify job timeouts: ...` | A hosted job's `timeoutSec` is inside the limit but within 40 s of it. The agent keeps 40 s of the limit to finish cleanly, so a run still going then ends early with a note. Set `timeoutSec` to the limit less 40 s or lower (260 on Hobby). Carry-out won't rerun such a job. |
| `ok vercel carry-out reruns: reruns of ... run when the cycle has their timeoutSec free; ...` (or `netlify`) | Not a problem. These hosted jobs' `timeoutSec` is above the limit less 130 s, so a rerun from carry-out runs only when the cycle has that much time free, and carry-out isn't sure to have time to record it. Set `timeoutSec` to the limit less 130 s or lower (170 on Hobby) if you rely on reruns. |
| `WARN` or `FAIL vercel CRON_SECRET: ...` | `FAIL`: it's empty or a placeholder such as `undefined`. `WARN`: shorter than 32 characters, or not set where doctor runs. Make one with `openssl rand -hex 32` and set it in the Vercel project. |
| `WARN host launchctl found` or `crontab found` | Only needed for local schedules. On Vercel, set `ARTEMIS_HOST=vercel` and the check goes away. |
| `POST /api/hooks/deploy` answers `503` | The deploy hook is off: no deploy hook secret is set. Set `DEPLOY_HOOK_SECRET` (16+ characters). A `401` means the webhook's signature doesn't match that secret. |
| A Vercel test call answers `already_ran_today` | The job already ran today, so Vercel is working. To run it again, call `/api/cron/<job>?force=1` with `Authorization: Bearer $CRON_SECRET`. |
| `FAIL skills skill tools listed` or a run fails with "Quiver doesn't serve Artemis skills" | The deployment doesn't serve `list_skills` and `get_skill`. Upgrade Quiver, or set `ARTEMIS_SKILLS_DIR` to a catalog checkout. |
| `FAIL skills job skills in Quiver: missing: ...` | The catalog Quiver pins has no skill of that name. Upgrade Quiver, or remove or rename the job in `jobs/`. |
| `FAIL <provider> ... model: No price for ...` | The model has no entry in `src/gateway/prices.ts`. Add one under `models.prices`, in USD per million tokens. |
| A job is paused with `failed: auth <service>` | A 401 or 403 from that service. Fix the key, then run `doctor`; it resumes the job once the service passes. |
| A run is refused as `already_ran_today`, `locked` or `paused` | See [Start](#what-a-run-looks-like). `--force` overrides only `already_ran_today`. |
| A run fails with `spend cap reached` | The run or the day reached `models.spend.perJobUsd` or `perDayUsd`. Raise the cap or wait for the next day. |
| A scheduled job never runs | Check `npx artemis schedule install --dry-run` lists it. On Vercel and Netlify, `hosted: false` jobs are left out, and on Vercel Hobby so are jobs that run more often than every 15 minutes; see [Hosts](#hosts). Local logs from launchd or cron are under `runs/`. |

Still stuck? Open an [issue](https://github.com/built-for-devs/artemis-agent/issues) with the `doctor` output, the run's `failed_step` and error, and your host. Issues are public: keys are redacted from logs, but workspace content is not, so don't paste a run log written with `logs.content: true`. Report security issues privately, as [SECURITY.md](SECURITY.md) says.

## Development

Requires Node.js 22.18.0 or later (`engines.node` is `>=22.18.0`), the first 22.x release that strips TypeScript types by default. CI tests on Node.js 22. The built checkout (`node dist/src/cli.js`) also runs on 22.15 to 22.17, where npm warns `EBADENGINE` on install; TypeScript job or config files there need `NODE_OPTIONS=--experimental-strip-types`.

```sh
npm ci
npm run lint    # tsc --noEmit over src, jobs and tests
npm test        # vitest with v8 coverage
npm run build   # tsc to dist/
```

`npm test` enforces coverage thresholds of 80% for lines, statements and functions, and 70% for branches. The entry points `src/cli.ts`, `src/hosts/vercel/handler.ts`, `src/hosts/netlify/functions.ts` and `src/hosts/railway/server.ts` are excluded from coverage.

```
src/           runtime: cli, config, runner, gateway, quiver client, carry-out, connectors, hosts, telemetry
jobs/          one job definition per file
fixtures/      workspace fixture for eval, and synthetic data
src/skills/    skill loader: Quiver's list_skills and get_skill, or a local catalog checkout
tests/         vitest suites
scripts/       claude-code-eval harness
artemis.config.example.ts   the environment-driven config
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Skills live in the [Artemis catalog](https://github.com/built-for-devs/artemis), not here, so changes to what a skill does go there.

## Security

Report security issues privately. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
