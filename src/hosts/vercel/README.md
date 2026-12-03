# Vercel host

Jobs run as Vercel Functions triggered by Vercel cron jobs. The deploy webhook is a function too.

## Limits

- **Hobby:** cron jobs run once per day, and Vercel may invoke them anywhere inside the scheduled hour. Functions run at most 300 seconds.
- **Pro:** cron jobs can run once per minute and are invoked inside the scheduled minute. Functions run up to 800 seconds.

Source: https://vercel.com/docs/cron-jobs/manage-cron-jobs and https://vercel.com/docs/functions/limitations#max-duration.

Set `vercel: { plan: "hobby" | "pro" }` in `artemis.config.ts`. On Hobby, `schedule install` leaves out jobs that run more than once a day and runs carry-out daily at 08:00 (config timezone). Jobs with `hosted: false` (`ai-visibility`, `agent-readiness`, the `change-pipeline` poll) stay off Vercel; run them on local or Railway, or move the team to a host without a function ceiling.

## Install

```sh
npm install
npm run build
node dist/src/cli.js schedule install --dry-run
node dist/src/cli.js schedule install
```

This writes:

- `vercel.json`: one `crons` entry per hosted job plus carry-out, each `{ "path": "/api/cron/<job>", "schedule": "<cron in UTC>" }`; `buildCommand: "npm run build"`; and `functions["api/**/*.js"]` with `maxDuration` (300 or 800) and `includeFiles` for `dist/` (skills load from Quiver). Other keys and crons already in the file are kept.
- `api/cron/[job].js` and `api/hooks/deploy.js`, which re-export the handlers in `dist/src/hosts/vercel/handler.js`.

In a client repo that installs the agent as a package, `npx artemis schedule install` writes function files that re-export `artemis-agent/hosts/vercel`, sets `includeFiles` to the config file, the jobs folder and `node_modules/artemis-agent`, and adds no `buildCommand`. See [Use as a dependency](../../../README.md#use-as-a-dependency).

Vercel cron expressions are UTC. Install converts each schedule from the config timezone using the offset in force that day; re-run it when daylight saving changes the offset.

## Environment

Set in the Vercel project: `CRON_SECRET` (Vercel sends it as `Authorization: Bearer <CRON_SECRET>` on every cron call and the handler rejects calls without it), `QUIVER_MCP_URL`, `QUIVER_AGENT_KEY`, `ANTHROPIC_API_KEY`, `ARTEMIS_HOST=vercel`, and any connector keys. Without a committed `artemis.config.ts`, the build compiles `artemis.config.example.ts`, which reads everything from the environment.

## Webhook

Point a GitHub webhook (content type `application/json`, events: pushes, pull requests, deployment statuses) at `https://<your-app>.vercel.app/api/hooks/deploy` with the secret from `DEPLOY_HOOK_SECRET`.

## Logs

No disk: run logs go to stdout and Vercel's runtime logs keep them for the plan's retention window. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to export spans and logs elsewhere.
