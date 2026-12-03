// Prints how the bug-report redactor handles each attack string from the security review:
// PASS when no leak survives and every kept phrase does. Used for the PR's before/after table.
import * as redaction from "../src/bugs/redact.ts";
import { parseConfig } from "../src/config.ts";
import { ATTACK_CONFIG, ATTACK_CONTEXT, ATTACKS } from "../tests/fixtures/bug-attacks.ts";

const config = parseConfig({ models: { keys: { anthropic: "sk-ant-test-key-0000000000" } }, ...ATTACK_CONFIG });
// domainsFrom exists only after the security fixes; the same script also runs on the code before them.
const domainsFrom = (redaction as { domainsFrom?: typeof redaction.domainsFrom }).domainsFrom;
const r = redaction.createRedaction({
  config,
  names: redaction.namesFrom(config, ATTACK_CONTEXT),
  ...(domainsFrom ? { domains: domainsFrom(config, ATTACK_CONTEXT) } : {}),
  home: "/Users/jane",
});
let failed = 0;
for (const a of ATTACKS) {
  const out = r.redact(a.input);
  const leaked = a.leaks.filter((l) => out.includes(l));
  const lost = (a.keep ?? []).filter((k) => !out.includes(k));
  const ok = leaked.length === 0 && lost.length === 0;
  if (!ok) failed += 1;
  const why = [...leaked.map((l) => `leaks ${l}`), ...lost.map((k) => `lost ${k}`)].join("; ");
  process.stdout.write(`${ok ? "PASS" : "FAIL"}\t${a.id}\t${JSON.stringify(out)}${why ? `\t${why}` : ""}\n`);
}
process.stdout.write(`${ATTACKS.length - failed} of ${ATTACKS.length} pass\n`);
