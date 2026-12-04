# Contributing to the Artemis agent

Thanks for helping. The agent runs skills it does not own, so most of the care here is about what it is allowed to do, not about style.

## Ground rules

- **Skills are not here.** Skills and adapters live in the [Artemis catalog](https://github.com/built-for-devs/artemis). Quiver vendors the catalog and serves it over MCP (`list_skills`, `get_skill`); the runner loads skills from there, or from a local catalog checkout named by `ARTEMIS_SKILLS_DIR`. Change a skill in the catalog.
- **Nothing leaves the workspace without a decision.** Outbound actions run only for a decision answered yes, and carry out exactly the payload the approver saw. Changes to `src/carryout/`, `src/connectors/` or `src/runner/outbound.ts` need a test that proves this still holds.
- **The agent never changes context itself.** Do not add a path that applies context, calls `answer_decision`, or exposes a code-only tool to a model. The only context tool a model may get is `propose_context_update`, through the `quiver.propose` scope: it creates a proposal a person accepts or rejects in Quiver. The forbidden and code-only lists in `src/quiver/tools.ts` are checked by tests.
- **Secrets stay out of logs and output.** Keys and tokens are redacted before anything is written. Never log a credential, and never return one from a tool.
- **Secrets enter through `env()` in the config file.** Code outside the config reads the validated config object.

## Setup

Requires Node.js 22.18.0 or later.

```sh
npm ci
npm run lint
npm test
```

`npm test` runs the vitest suite with coverage. Tests run without a live Quiver, model provider or connector: they use fakes and stubs. Do not add a test that calls a live service.

## Making a change

1. Open an issue first for anything that changes behaviour, a config key or a host.
2. Branch from `main`. Keep one change per pull request.
3. Add or update tests with the change. Coverage must stay above the thresholds in `vitest.config.ts`.
4. Run `npm run lint`, `npm test` and `npm run build`.
5. Use conventional commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

## Pull requests

Fill in the pull request template. Say what changed, which checks you ran, and whether the change touches anything that sends, posts, spends or writes to Quiver. Those changes need a reviewer who has read [SECURITY.md](SECURITY.md).

## Security

Report vulnerabilities privately, not in a public issue. See [SECURITY.md](SECURITY.md).
