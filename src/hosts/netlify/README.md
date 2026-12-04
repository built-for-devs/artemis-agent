# Netlify host

Each job has a scheduled function that only enqueues: scheduled functions have a 30-second limit. The work runs in one background function, which has 15 minutes. This works on the Free plan.

Source: https://docs.netlify.com/build/functions/scheduled-functions/ and https://docs.netlify.com/build/functions/background-functions/.

## Install

```sh
npm install
npm run build
npx artemis schedule install --dry-run
npx artemis schedule install
```

This writes:

- `netlify/functions/artemis-<job>.mjs` per hosted job and for carry-out, each exporting `config = { schedule: "<cron in UTC>" }` and POSTing a signed `{ job }` body to the background function.
- `netlify/functions/artemis-run-background.mjs`: the `-background` suffix makes it a background function; it verifies the signature (HMAC-SHA256 of `<X-Artemis-Timestamp>.<body>`, rejected when older than 5 minutes), checks the job is a known job, then runs the job, carry-out, or a deploy event.
- `netlify/functions/artemis-deploy-hook.mjs`, served at `/api/hooks/deploy`: verifies and dedupes, answers `202`, and hands change-pipeline to the background function. It answers `503` while no deploy hook secret is set, and `401` for a missing or wrong signature.
- A managed block in `netlify.toml` (`[build] command = "npm run build"`, `[functions] directory` and `included_files` for `dist/` (skills load from Quiver)). Everything else in the file is kept.

In a client repo that installs the agent as a package, `npx artemis schedule install` writes functions that import `artemis-agent/hosts/netlify`, lists the config file, the jobs folder and `node_modules/artemis-agent` in `included_files`, and leaves out the `[build]` command. See [Use as a dependency](../../../README.md#use-as-a-dependency).

Netlify schedules are UTC; install converts from the config timezone using that day's offset. Jobs with `hosted: false` stay off Netlify. A job's `timeoutSec` must fit inside the background function's 15 minutes, and should sit well below it: the agent holds the last 40 s back (a run's work ends at 860 s) to finish cleanly, counted from when the background function started, and carry-out needs up to 90 s more to record a rerun. A run that would pass that point skips its redraft or review, or stops, and calls `run_finished`. `doctor` warns for a `timeoutSec` above 860 s and fails above 900 s; its `carry-out reruns` line lists jobs above 770 s, where a rerun from carry-out isn't sure to have time to record itself (not a warning). Netlify's limit is fixed, so a job that needs more has to do less, or run elsewhere.

## Environment

`ARTEMIS_RUN_SECRET` (signs scheduled-to-background calls), `QUIVER_MCP_URL`, `QUIVER_AGENT_KEY`, `ANTHROPIC_API_KEY`, `ARTEMIS_HOST=netlify`, `DEPLOY_HOOK_SECRET` and any connector keys. Netlify sets `URL`, which the scheduled functions use to reach the background function.

## Logs

No disk: run logs go to stdout and Netlify's function logs. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to export spans and logs.
