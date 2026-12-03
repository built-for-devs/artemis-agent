// Prints how the bug-report redactor handles each attack string from the security review:
// PASS when no leak survives and every kept phrase does. `--round 3` runs the third round's
// cases (`--round cli` the command-line flag cases) and times redact and scan on 16 KB pathological inputs. The same script runs on older
// code (for the PR's before/after table), so it only uses what every version exports.
import * as redaction from "../src/bugs/redact.ts";
import { parseConfig } from "../src/config.ts";
import { ATTACK_CONFIG, ATTACK_CONTEXT, ATTACKS } from "../tests/fixtures/bug-attacks.ts";
import { CLI_ATTACKS } from "../tests/fixtures/bug-attacks-cli.ts";
import { PATHOLOGICAL, R3_ATTACKS, R3_CONTEXT_EXTRA } from "../tests/fixtures/bug-attacks-r3.ts";

const round = process.argv.includes("--round") ? process.argv[process.argv.indexOf("--round") + 1] : "2";
const round3 = round === "3";
const context = round3 ? { ...ATTACK_CONTEXT, ...R3_CONTEXT_EXTRA } : ATTACK_CONTEXT;
const attacks = round === "cli" ? CLI_ATTACKS : round3 ? R3_ATTACKS : ATTACKS;
const config = parseConfig({ models: { keys: { anthropic: "sk-ant-test-key-0000000000" } }, ...ATTACK_CONFIG });
// domainsFrom exists only after the round 2 fixes.
const domainsFrom = (redaction as { domainsFrom?: typeof redaction.domainsFrom }).domainsFrom;
const r = redaction.createRedaction({
  config,
  names: redaction.namesFrom(config, context),
  ...(domainsFrom ? { domains: domainsFrom(config, context) } : {}),
  home: "/Users/jane",
});

let failed = 0;
for (const a of attacks) {
  const out = r.redact(a.input);
  const leaked = a.leaks.filter((l) => out.includes(l));
  const lost = (a.keep ?? []).filter((k) => !out.includes(k));
  const ok = leaked.length === 0 && lost.length === 0;
  if (!ok) failed += 1;
  const why = [...leaked.map((l) => `leaks ${JSON.stringify(l)}`), ...lost.map((k) => `lost ${JSON.stringify(k)}`)].join("; ");
  process.stdout.write(`${ok ? "PASS" : "FAIL"}\t${a.id}\t${JSON.stringify(out)}${why ? `\t${why}` : ""}\n`);
}
process.stdout.write(`${attacks.length - failed} of ${attacks.length} pass\n`);

if (round3) {
  for (const [name, input] of Object.entries(PATHOLOGICAL)) {
    const t0 = performance.now();
    r.redact(input);
    const t1 = performance.now();
    r.scan(input);
    const t2 = performance.now();
    const ok = t1 - t0 < 100 && t2 - t1 < 100;
    process.stdout.write(`${ok ? "PASS" : "FAIL"}\t16 KB ${name}\tredact ${(t1 - t0).toFixed(0)} ms, scan ${(t2 - t1).toFixed(0)} ms\n`);
  }
}
