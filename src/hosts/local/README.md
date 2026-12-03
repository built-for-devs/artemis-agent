# Local host

Runs on the operator's machine: a laptop, a Mac Mini, a Linux box. Same job files as every other host.

## Install

```sh
npm install
npm run build
node dist/src/cli.js doctor
node dist/src/cli.js schedule install --dry-run
node dist/src/cli.js schedule install
```

- **macOS** writes one launchd agent per job, plus one for carry-out, to `~/Library/LaunchAgents/dev.artemis.<job>.plist` and loads each with `launchctl bootstrap gui/<uid>`. Weekly and daily jobs use `StartCalendarInterval`; `every` schedules and carry-out use `StartInterval`.
- **Linux and other Unix** replace one managed block in your crontab (between `# >>> artemis-agent` and `# <<< artemis-agent`) through `crontab -`. Every other crontab line is kept. The block starts with `CRON_TZ=<config timezone>`, which cronie and Vixie cron honour.

Each entry runs `node dist/src/cli.js run <job>` through your login shell (`$SHELL -lc`), so the environment variables in your shell profile supply the secrets. No secret is written into a plist or the crontab. Times in job files are in the config's `timezone`; on macOS they are converted to the machine's timezone at install, so re-run `schedule install` when daylight saving changes either offset.

In a client repo that installs the agent as a package, run `npx artemis schedule install` instead; each entry then runs the installed package's CLI (`node <package>/dist/src/cli.js run <job>`, the file the `artemis` bin links to) from the client repo. See [Use as a dependency](../../../README.md#use-as-a-dependency).

Remove everything install wrote:

```sh
node dist/src/cli.js schedule install --uninstall
```

## Logs

Each run writes `runs/<job>/<run_id>.jsonl`, pruned after 30 days (`logs.retentionDays`). launchd's own stdout and stderr go to `runs/launchd/<job>.out.log` and `.err.log`; cron's go to `runs/cron.log`.

```sh
node dist/src/cli.js logs <run_id>
node dist/src/cli.js logs <run_id> --follow
```

## Webhooks

A laptop rarely receives webhooks, so `change-pipeline` also has the schedule `every 30m`: it polls each repo in `watch.repos` for commits on `watch.branch` that are not marked seen in Quiver. The first poll of a repo records the current head as the baseline.
