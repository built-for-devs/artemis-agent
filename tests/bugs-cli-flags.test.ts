// Command-line secrets, matching hosted Quiver's CLI-flag rule.
import { describe, expect, it } from "vitest";
import { BugReportSchema } from "../src/bugs/contract.ts";
import { createRedaction, domainsFrom, namesFrom } from "../src/bugs/redact.ts";
import { BugReporter } from "../src/bugs/reporter.ts";
import { MemoryBugStore } from "../src/bugs/store.ts";
import { ATTACK_CONFIG, ATTACK_CONTEXT } from "./fixtures/bug-attacks.ts";
import { CLI_ATTACKS } from "./fixtures/bug-attacks-cli.ts";
import { fakeQuiver, fixedNow, makeConfig } from "./helpers.ts";

const config = makeConfig(ATTACK_CONFIG);
const r = createRedaction({ config, names: namesFrom(config, ATTACK_CONTEXT), domains: domainsFrom(config, ATTACK_CONTEXT), home: "/Users/jane" });

describe("command-line flags", () => {
  it.each(CLI_ATTACKS.map((a) => [a.id, a] as const))("%s", (_id, attack) => {
    const out = r.redact(attack.input);
    for (const leak of attack.leaks) expect(out).not.toContain(leak);
    for (const keep of attack.keep ?? []) expect(out).toContain(keep);
    expect(r.scan(out)).toBeNull();
  });

  it("leaves ssh -p 2222 untouched, and the scan agrees", () => {
    expect(r.redact("ssh -p 2222 host")).toBe("ssh -p 2222 host");
    expect(r.scan("ssh -p 2222 host")).toBeNull();
  });

  it("the scan flags an unredacted credential flag", () => {
    expect(r.scan("curl -u admin:hunter2 https://x.io")).toEqual({ rule: "cli flag" });
    expect(r.scan("mysql -phunter2")).toEqual({ rule: "cli flag" });
  });

  it("an ask-mode report never carries curl -u credentials", async () => {
    const { fake, client } = await fakeQuiver();
    fake.tools["report_bug"] = { description: "File a bug.", handler: () => ({ status: "filed" }) };
    const reporter = new BugReporter({ config: makeConfig({ ...ATTACK_CONFIG, bugReports: { mode: "ask" } }), quiver: client, store: new MemoryBugStore(), print: () => undefined, now: fixedNow() });
    reporter.capture({ source: "tool_error", tool: "save_artifact", message: "Internal error running: curl -u admin:hunter2 https://x.io", via: "code" });
    await reporter.flush();
    const report = BugReportSchema.parse((fake.decisions[0]!["action"] as { params: { report: unknown } }).params.report);
    expect(JSON.stringify(report)).not.toMatch(/hunter2|admin:/);
    expect(report.error).toContain("curl -u [redacted] https://x.io");
  });
});
