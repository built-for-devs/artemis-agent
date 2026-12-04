# Vercel host

Jobs run as Vercel Functions, started by [Vercel Schedules](https://vercel.com/docs/schedules). The deploy webhook is a function too.

Using a gtm-stack repo? Follow its RUNBOOK (`npm run schedule:vercel` runs the install below). The commands here use `npx artemis <command>`; in a clone of this repo, run `npm run build` first.

## Plans and limits

Set `vercel: { plan: "hobby" | "pro" | "enterprise" }` in `artemis.config.ts` (`ARTEMIS_VERCEL_PLAN` in a gtm-stack repo).

| Plan | Function limit (`maxDuration`) | Most frequent schedule |
|---|---|---|
| Hobby (default) | 300 seconds | every 15 minutes, with up to 15 minutes of jitter |
| Pro | 800 seconds | every minute |
| Enterprise | 800 seconds (the agent uses Pro's limits) | every minute |

Source: https://vercel.com/docs/schedules and https://vercel.com/docs/functions/limitations#max-duration.

On Hobby, `schedule install` leaves out jobs that run more often than every 15 minutes, and runs carry-out at most every 15 minutes. A carry-out interval that a cron can't run at even gaps (50 or 90 minutes, say) is rounded up to the next one that can (60, 120), with a note. A hosted job whose `timeoutSec` is longer than the plan's function limit is cut off mid-run: `schedule install` notes it, and `doctor` fails it. Keep `timeoutSec` well below the limit: the agent holds the last 40 s of the plan's limit back to finish cleanly (a run's work ends at 260 s on Hobby, 760 s on Pro and Enterprise), counted from when the invocation started, and carry-out needs up to 90 s more to record a rerun. A run that would pass that point skips its redraft or review, or stops, and calls `run_finished`, so Quiver doesn't show it "running". `doctor` and `schedule install` warn for a `timeoutSec` above the limit less 40 s (260 s on Hobby, 760 s on Pro and Enterprise). A `carry-out reruns` line (not a warning) lists jobs with a `timeoutSec` above the limit less 130 s (170 s on Hobby, 670 s on Pro and Enterprise): a rerun from carry-out runs when the cycle has the time, and otherwise stays answered. Jobs with `hosted: false` (`ai-visibility`, `agent-readiness`, the `change-pipeline` poll) stay off Vercel; run them on local or Railway, or move the team to a host without a function ceiling.

## Install

```sh
npx artemis schedule install --dry-run
npx artemis schedule install
```

This writes:

- `vercel.json`:
  - `schedules`: one entry per hosted job plus carry-out, named `artemis-<job>`. Each runs in the config's `timezone`, so daylight saving needs no reinstall:

    ```json
    "artemis-daily-review": { "schedule": "30 7 * * *", "timezone": "America/Chicago", "path": "/api/cron/daily-review", "requestMethod": "GET" }
    ```

  - `functions["api/**/*.js"]`: `maxDuration` for the plan, and `includeFiles` for what the functions load at runtime.
  - In this repo's own checkout, `buildCommand: "npm run build"` and `includeFiles` for `dist/` (skills load from Quiver).
  - Other keys, other schedules and other `crons` already in the file are kept.
- `api/cron/[job].js` and `api/hooks/deploy.js`, which re-export the handlers.

In a client repo that installs the agent as a package, the function files re-export `artemis-agent/hosts/vercel`, `includeFiles` lists the config file, the jobs folder and `node_modules/artemis-agent`, and no `buildCommand` is added. See [Use as a dependency](../../../README.md#use-as-a-dependency).

Re-run install when jobs, the plan or the timezone change. Installing again never schedules a job twice.

### From Cron Jobs to Schedules

Earlier versions wrote legacy `crons` entries in UTC. Install now converts the `crons` entries it wrote to `schedules`, in the same change, so no job runs twice. A cron counts as one it wrote only when its path is exactly `/api/cron/<name>`, with no query, and `<name>` is `carryout` or one of your jobs. Every other cron is kept on install and uninstall, including your own `/api/cron/...` entries.

Each schedule targets the job's route (a `path` target) with `GET`, not a private function. The one route serves every job, and Vercel sends `CRON_SECRET` to path targets as a Bearer token, which the handler checks. That also lets you call a job by hand (below).

Install owns only schedules named `artemis-<job>` that target `/api/cron/<job>`. Your own schedules are kept, even ones that target `/api/cron/`. If one of yours is already named `artemis-<job>`, install stops and writes nothing.

Remove what install wrote, and nothing else:

```sh
npx artemis schedule install --uninstall
```

## Environment

Set in the Vercel project:

- `CRON_SECRET`: Vercel sends it as `Authorization: Bearer <CRON_SECRET>` on every scheduled call, and the handler rejects calls without it. An empty or placeholder value such as `undefined` authorises nothing. Use 32 or more random characters: `openssl rand -hex 32`. `doctor` fails an empty value or a placeholder such as `undefined`, and warns on a short one.
- `QUIVER_MCP_URL`, `QUIVER_AGENT_KEY`, the model key (`ANTHROPIC_API_KEY` by default), `ARTEMIS_HOST=vercel`, `ARTEMIS_TIMEZONE`, and any connector keys.

Without a committed `artemis.config.ts`, the build in this repo's checkout compiles `artemis.config.example.ts`, which reads everything from the environment.

## Run a job by hand

Click **Run Schedule** in the project's **Schedules** page, or call the route with the secret:

```sh
curl -H "Authorization: Bearer $CRON_SECRET" https://<your-app>.vercel.app/api/cron/daily-review
```

A job that already ran today answers `{"status":"refused","reason":"already_ran_today"}`. That means Vercel is working. To run it again the same day, add `?force=1`:

```sh
curl -H "Authorization: Bearer $CRON_SECRET" "https://<your-app>.vercel.app/api/cron/daily-review?force=1"
```

`?force=1` works only on a call that carries the secret, and never overrides a run that is still going (a live lock). `carryout` is never limited to once a day.

Carry-out uses the same route for a failed run's **Retry now**: it calls `/api/cron/<job>?force=1&retry=<decision id>` on `VERCEL_PROJECT_PRODUCTION_URL` (or `vercel.url`) with `CRON_SECRET`, and the handler reads the failed run's deploy event and audience from that decision. It answers `409` when the job is paused or locked, `503` when it can't run the job after answering (no `waitUntil`; carry-out then runs it itself), and otherwise `202`, then runs the job in that invocation. Carry-out counts the retry as done only when a later cycle finds the job's run. Without a production URL or `CRON_SECRET`, retries run inside carry-out.

## Webhook

Point a GitHub webhook (content type `application/json`, events: pushes, pull requests, deployment statuses) at `https://<your-app>.vercel.app/api/hooks/deploy` with the secret from `DEPLOY_HOOK_SECRET`.

| Answer | Meaning |
|---|---|
| `202` | Accepted; `change-pipeline` runs after the response. |
| `503` | The hook is off: no deploy hook secret is set. Set `DEPLOY_HOOK_SECRET` (16+ characters). |
| `401` | The signature is missing or doesn't match the secret. |

## Logs

No disk: run logs go to stdout and Vercel's runtime logs keep them for the plan's retention window. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to export spans and logs elsewhere.
