# Run the Artemis agent locally

Start with one manual job before adding a scheduler or outbound connectors. Use a test Quiver Hosted workspace if you're trying the agent for the first time: a job can save records and create decisions, and uses your model account. Self-hosted Quiver doesn't have the tools the agent requires.

## 1. Build the agent

Install Node.js 22 or newer and Git. Then, from a terminal:

```sh
git clone https://github.com/built-for-devs/artemis-agent.git
cd artemis-agent
npm ci
cp artemis.config.example.ts artemis.config.ts
npm run build
```

The install fetches the Artemis plugin as a Git dependency. Set `ARTEMIS_SKILLS_DIR` to the root of a local plugin checkout if you want to test changes to its `skills/` or `adapters/`.

## 2. Set credentials and check the connection

Set these values in your shell environment or inject them from a secret store. Keep secrets out of `artemis.config.ts` and version control.

| Variable | Set it to |
|---|---|
| `QUIVER_AGENT_KEY` | The workspace-scoped agent key for Quiver Hosted, not a personal token. |
| `QUIVER_MCP_URL` | Your Hosted MCP endpoint if it differs from `https://www.quivergtm.dev/api/mcp`. |
| `ANTHROPIC_API_KEY` | Your model provider key when using the example's Anthropic configuration. |

The example starts in `local` mode. You can leave outbound connector credentials unset. If you change models or providers, set the matching key and choose models your account can access; each model needs a price for spend caps to work. See [configuration](../README.md#config) for alternatives and run `npm run build` after editing the config.

```sh
node dist/src/cli.js doctor
```

If Quiver is unreachable or required tools are missing, check the agent key and confirm the endpoint is for Quiver Hosted. `doctor` also checks the scheduler tool (`launchctl` on macOS or `crontab` on Linux) even before you install a schedule. It checks key presence and model prices; a successful check doesn't prove your provider account can call every model. On an existing workspace, `doctor` may resume jobs paused for a service it verifies.

## 3. Run a job before scheduling it

If your workspace doesn't have context yet, run onboarding in the [Artemis plugin](https://github.com/built-for-devs/artemis). In the plugin, run `/artemis:rubric` for the output type `context-health-report` and confirm saving the rubric to Quiver. The agent asks for a workspace rubric instead of scoring against one it wrote.

```sh
node dist/src/cli.js run context-health
```

Check the returned `status` and `run_id`. If the job found something to act on, look for its report and decisions in Quiver. It does not change positioning directly or publish anything. If the run fails, check the returned reason or use `node dist/src/cli.js logs <run_id>` to identify the failing step.

Preview the schedule without installing it:

```sh
node dist/src/cli.js schedule install --dry-run
```

Review which jobs and carry-out the preview includes. Install a schedule only when you're ready for recurring cost and writes to that workspace. For scheduler environment and deployment details, see the [local host guide](../src/hosts/local/README.md) and the [host options](../README.md#hosts).
