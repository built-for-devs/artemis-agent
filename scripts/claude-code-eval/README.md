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

1. Writes a temp MCP config with one server, `quiver`, that runs `fake-quiver-stdio.ts`: the
   `FakeQuiver` tools over MCP stdio, loaded with the fixture workspace. Every call it receives
   (tool, arguments, result) is appended to a JSON-lines log.
2. Runs `claude -p "<prompt>" --plugin-dir <artemis> --mcp-config <cfg> --strict-mcp-config
   --setting-sources "" --output-format stream-json --verbose --permission-mode bypassPermissions
   --max-turns 30` in an empty temp directory. `--setting-sources ""` keeps your own plugins,
   skills and MCP servers out of the run; plugin hooks are disabled (the SessionStart hook
   would run the brief first) unless you pass `--with-hooks`. An appended system prompt names
   the skill under test and says to ask questions and stop rather than wait.
   `stream-json` is used instead of `json` so the grader also sees non-Quiver tool uses
   (Skill, Write, Bash); the final `result` event is the same object `json` prints.
3. Grades every assertion with a second `claude -p` call with no tools, no plugin and no MCP
   servers. It gets the prompt, expected output, assertions, the final text and the tool-call
   log, and returns `{ "results": [{ "assertion", "pass", "reason" }] }` (enforced with
   `--json-schema`).

Up to 4 evals run at once. Results go to `results/<timestamp>.json` (git-ignored), rewritten
after each eval, with the final text, Quiver calls and grades for every eval.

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

It prints pass/fail per assertion as each eval finishes, then a summary per skill, and exits
1 when any assertion fails or any eval errors.

## Limits

- The fake Quiver serves the fixture workspace as is. Eval prompts that describe a different
  fixture in the prompt text ("Fixture: list_decisions tool is missing") are not reshaped, so
  those assertions can fail for fixture reasons, not skill reasons.
- Each run is one non-interactive turn; skills that ask questions stop there.
