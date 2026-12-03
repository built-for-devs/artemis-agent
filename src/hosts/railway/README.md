# Railway host

One persistent Node process: an HTTP server for the deploy webhook and an in-process scheduler. No function time limits, so `hosted: false` jobs run here too.

## Deploy

- Build command: `npm run build`
- Start command: `node dist/src/hosts/railway/server.js`
- Variables: `QUIVER_MCP_URL`, `QUIVER_AGENT_KEY`, `ANTHROPIC_API_KEY`, `ARTEMIS_HOST=railway`, `DEPLOY_HOOK_SECRET`, connector keys. Railway sets `PORT`.

In a client repo that installs the agent as a package, there is no build command and the start command is `node node_modules/artemis-agent/dist/src/hosts/railway/server.js`. See [Use as a dependency](../../../README.md#use-as-a-dependency).

`node dist/src/cli.js schedule install` writes nothing on Railway; it prints each job's schedule. The scheduler ticks on every minute in the config timezone and runs due jobs one at a time; a job that is still queued or running is not queued twice. Quiver's run lock still applies, so a second process never runs the same job at once.

Routes: `GET /health`, `POST /api/hooks/deploy`.

## Logs

Railway has a disk, so each run writes `runs/<job>/<run_id>.jsonl` (pruned after 30 days) as well as the scheduler's lines on stdout. Attach a volume at the app directory to keep `runs/` across deploys, or set `OTEL_EXPORTER_OTLP_ENDPOINT`.
