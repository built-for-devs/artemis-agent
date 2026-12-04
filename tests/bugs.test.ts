import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classify, isExpectedToolError } from "../src/bugs/classify.ts";
import { BugReportSchema } from "../src/bugs/contract.ts";
import { issueRepo, newIssueUrl } from "../src/bugs/fallback.ts";
import { fingerprintOf, normalizeError } from "../src/bugs/fingerprint.ts";
import { createRedaction, namesFrom } from "../src/bugs/redact.ts";
import { admit, FileBugStore, MemoryBugStore, remember } from "../src/bugs/store.ts";
import { AuthError, ConfigError, QuiverToolError, QuiverUnreachableError, RateLimitError, SkillLoadError, SpendCapError, TimeoutError } from "../src/errors.ts";
import { StepError } from "../src/runner/skill.ts";
import { makeConfig } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "artemis-bugs-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("fingerprint", () => {
  it("strips ids, numbers, timestamps and URLs before hashing", () => {
    const a = normalizeError("Decision 'dec_12' not saved at 2026-11-27T10:00:00.000Z: see https://acme.quivergtm.dev/d/dec_12 (took 341ms, run 9f8e7d6c-1a2b-3c4d-5e6f-7a8b9c0d1e2f)");
    const b = normalizeError("Decision 'dec_98' not saved at 2026-12-01T08:15:30Z: see https://other.example.com/x?y=1 (took 12ms, run 00000000-1111-2222-3333-444444444444)");
    expect(a).toBe(b);
    expect(a).not.toMatch(/\d/);
    expect(a).not.toContain("http");
  });

  it("is stable for the same inputs and changes with area, kind, tool, error type, code or top frames", () => {
    const base = { area: "quiver" as const, kind: "tool_error" as const, tool: "save_artifact", errorType: "QuiverToolError", code: "internal_error", frames: ["at a (src/x.ts)", "at b (src/y.ts)", "at c (src/z.ts)"], error: "boom at row 12" };
    const fp = fingerprintOf(base);
    expect(fp).toBe(fingerprintOf({ ...base, error: "boom at row 99" }));
    expect(fp).toMatch(/^quiver:tool_error:[0-9a-f]{16}$/);
    expect(BugReportSchema.shape.fingerprint.safeParse(fp).success).toBe(true);
    expect(fingerprintOf({ ...base, area: "artemis" })).not.toBe(fp);
    expect(fingerprintOf({ ...base, kind: "crash" })).not.toBe(fp);
    expect(fingerprintOf({ ...base, tool: "update_artifact" })).not.toBe(fp);
    expect(fingerprintOf({ ...base, errorType: "TypeError" })).not.toBe(fp);
    expect(fingerprintOf({ ...base, code: "500" })).not.toBe(fp);
    expect(fingerprintOf({ ...base, frames: ["at a (src/x.ts)", "at other (src/w.ts)"] })).not.toBe(fp);
    // Frames below the top three, and the skill or job, do not split a bug.
    expect(fingerprintOf({ ...base, frames: [...base.frames, "at d (src/runner/index.ts)"] })).toBe(fp);
    expect(fingerprintOf({ ...base, error: "a different failure" })).not.toBe(fp);
  });
});

describe("redaction", () => {
  const config = makeConfig({
    quiver: { url: "https://acme-co.quivergtm.dev/api/mcp", key: "qk_agent_secret_123" },
    watch: { repos: ["acmecorp/rocketship-site"] },
    connectors: { github: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", emailFrom: "news@rocketship.dev" },
  });
  const names = namesFrom(config, { productName: "Rocketship", positioningStatement: "Rocketship is the launch pad for APIs." });
  const r = createRedaction({ config, names, home: "/Users/jane" });

  it("removes secrets, emails, tokens, credential URLs, the workspace host, home paths and names", () => {
    const raw = [
      "key qk_agent_secret_123 and ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "Authorization: Bearer abc.def.ghijklmnop",
      "mail jane@acmecorp.com",
      "postgres://admin:hunter2@db.internal:5432/app",
      "https://api.example.com/x?api_key=zzz123&ok=1",
      "host acme-co.quivergtm.dev and other-ws.quivergtm.dev but keep www.quivergtm.dev",
      "file /Users/jane/clients/rocketship/runs/x.jsonl and /home/bob/x",
      "Rocketship by acmecorp failed in rocketship-site",
      "blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3ODk=",
      "sha 3f786850e387550fdab836ed7e6dc881de23001b3f786850e387550fdab836ed",
    ].join("\n");
    const out = r.redact(raw);
    for (const leak of ["qk_agent_secret_123", "ghp_abc", "abc.def.ghijklmnop", "jane@acmecorp.com", "hunter2", "zzz123", "acme-co.quivergtm", "other-ws", "/Users/jane", "/home/bob", "clients", "Rocketship", "acmecorp", "rocketship-site", "QUJDREVG", "3f786850e387"]) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain("www.quivergtm.dev");
    expect(out).toContain("[workspace]");
    expect(out).toContain("[email]");
    expect(out).toContain("[product]");
    expect(out).toContain("[path]");
    expect(r.scan(out)).toBeNull();
  });

  it("keeps ordinary slugs and paths", () => {
    const out = r.redact("carryout-rerun-some-decision-that-is-quite-long failed in src/runner/index.ts");
    expect(out).toBe("carryout-rerun-some-decision-that-is-quite-long failed in src/runner/index.ts");
  });

  it("the leak scan names the rule, never the value", () => {
    expect(r.scan("token qk_agent_secret_123")).toEqual({ rule: "secret" });
    expect(r.scan("ask jane@acmecorp.com")).toEqual({ rule: "email" });
    expect(r.scan("at acme-co.quivergtm.dev")).toEqual({ rule: "workspace host" });
    expect(r.scan("in /Users/jane/x")).toEqual({ rule: "home path" });
    expect(r.scan("about rocketship")).toEqual({ rule: "name" });
    // Shapes the redactor does not strip are caught here.
    expect(r.scan("AKIAIOSFODNN7EXAMPLE")).toEqual({ rule: "aws key" });
    expect(r.scan("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl")).toEqual({ rule: "jwt" });
    expect(r.scan("-----BEGIN RSA PRIVATE KEY-----")).toEqual({ rule: "pem block" });
    expect(r.scan("a plain error")).toBeNull();
  });

  it("finds names in config and context, and skips short, generic and Quiver names", () => {
    const found = namesFrom(makeConfig({ watch: { repos: ["acme/app", "acme/quiver-plugin"] } }), {
      companyName: "Acme Inc",
      orgId: "org_relaywire",
      positioningStatement: "Relaywire Cloud is the webhook layer.",
    });
    expect(found.map((n) => n.toLowerCase())).toEqual(expect.arrayContaining(["acme inc", "acme", "relaywire", "relaywire cloud"]));
    expect(found).not.toContain("app");
    expect(found.some((n) => /quiver/i.test(n))).toBe(false);
  });
});

describe("classify", () => {
  it("drafts a Quiver tool error unless it is an expected refusal", () => {
    expect(classify({ source: "tool_error", tool: "save_artifact", message: "Internal error: cannot read properties of undefined", via: "code", skill: "demo-post" })).toMatchObject({
      area: "quiver",
      kind: "tool_error",
      tool: "save_artifact",
      skill: "demo-post",
    });
    for (const message of ["not_found", "already_answered", "missing_sections: positioning", "Door limit reached for this workspace", "refused: locked", "already_ran_today", "Decision 'x' not found.", "This decision is already done."]) {
      expect(isExpectedToolError("save_artifact", message, "code")).toBe(true);
    }
    // The model's own bad arguments are expected; a server fault is not.
    expect(isExpectedToolError("save_artifact", "title: Too small: expected string to have >=1 characters", "model")).toBe(true);
    expect(isExpectedToolError("save_artifact", "something odd", "model")).toBe(true);
    expect(isExpectedToolError("save_artifact", "Internal server error", "model")).toBe(false);
    expect(isExpectedToolError("report_bug", "Internal server error", "code")).toBe(true);
    // A number in a limit is not a 5xx; a status is.
    expect(isExpectedToolError("save_artifact", "content: Too big: at most 500 characters", "model")).toBe(true);
    expect(isExpectedToolError("save_artifact", "upstream returned status 503", "model")).toBe(false);
    // Validation errors on code-built calls are agent bugs, except decisions the model wrote.
    expect(isExpectedToolError("run_finished", "summary: Invalid input", "code")).toBe(false);
    expect(isExpectedToolError("create_decision", "question: Too big: at most 500 characters", "code")).toBe(true);
  });

  it("drafts a run failure that is not a normal outcome", () => {
    const step = (s: string, e: unknown) => new StepError(s, e);
    for (const normal of [new SpendCapError("job", 2, 2.1), new AuthError("anthropic", 401), new RateLimitError("x"), new QuiverUnreachableError("down"), new TimeoutError("agent loop hit 40 turns"), Object.assign(new Error("Bad gateway"), { status: 502 })]) {
      expect(classify({ source: "run_failed", step: "agent", error: step("agent", normal), job: "j" })).toBeNull();
    }
    const inPackage = Object.assign(new Error("planned decision lost its key"), { stack: "Error: planned decision lost its key\n    at f (/srv/app/node_modules/artemis-agent/dist/src/runner/skill.js:1:1)" });
    expect(classify({ source: "run_failed", step: "decisions", error: step("decisions", inPackage), job: "j", skill: "s" })).toMatchObject({ area: "artemis-agent", kind: "run_failed", skill: "s" });
    // The same message thrown outside the package (a client's code) is not the agent's bug.
    expect(classify({ source: "run_failed", step: "decisions", error: step("decisions", new Error("planned decision lost its key")) })).toBeNull();
    // A programming error thrown outside the package (here, this test file) is of unknown area.
    expect(classify({ source: "run_failed", step: "context", error: step("context", new TypeError("x.map is not a function")) })).toMatchObject({ area: "unknown", kind: "crash" });
    expect(classify({ source: "run_failed", step: "start", error: new SkillLoadError("get_skill returned an unusable payload: skill: Required", "run_1"), skill: "s" })).toMatchObject({ area: "artemis", kind: "run_failed" });
    expect(classify({ source: "run_failed", step: "start", error: new SkillLoadError("load failed", "run_1", { cause: new QuiverUnreachableError("down") }) })).toBeNull();
    expect(classify({ source: "run_failed", step: "pre", error: step("pre", new Error("client hook broke")) })).toBeNull();
    expect(classify({ source: "run_failed", step: "finish", error: step("finish", new QuiverToolError("run_finished", "no run_id in response: {}")) })).toMatchObject({ area: "quiver", kind: "tool_error", tool: "run_finished" });
  });

  it("drafts a crash and ignores config problems", () => {
    expect(classify({ source: "crash", error: new RangeError("Invalid time value") })).toMatchObject({ area: "unknown", kind: "crash" });
    const inPackage = Object.assign(new RangeError("Invalid time value"), { stack: "RangeError: Invalid time value\n    at f (/srv/app/node_modules/artemis-agent/dist/src/util/dates.js:3:3)" });
    expect(classify({ source: "crash", error: inPackage })).toMatchObject({ area: "artemis-agent", kind: "crash" });
    expect(classify({ source: "crash", error: new ConfigError("artemis config is invalid") })).toBeNull();
  });

  it("drafts only refusals that look like a product fault", () => {
    for (const reason of ["paused", "locked", "already_ran_today", "refused"]) expect(classify({ source: "refusal", reason })).toBeNull();
    expect(classify({ source: "refusal", reason: "TypeError: Cannot read properties of null (reading 'lock_until')", job: "j" })).toMatchObject({ area: "quiver", kind: "refusal" });
    expect(classify({ source: "refusal", reason: "something unfamiliar" })).toBeNull();
  });
});

describe("dedupe store", () => {
  const now = new Date("2026-11-27T10:00:00Z");
  const at = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();

  it("admits a fingerprint once per 7 days and respects the daily cap", () => {
    expect(admit([], "quiver:tool_error:aaaa", now, 10)).toBe("ok");
    expect(admit([{ fingerprint: "quiver:tool_error:aaaa", at: at(24 * 6), outcome: "filed" }], "quiver:tool_error:aaaa", now, 10)).toBe("seen_recently");
    expect(admit([{ fingerprint: "quiver:tool_error:aaaa", at: at(24 * 8), outcome: "filed" }], "quiver:tool_error:aaaa", now, 10)).toBe("ok");
    const today = Array.from({ length: 2 }, (_, i) => ({ fingerprint: `f${i}xxxxxxx`, at: at(1), outcome: "filed" }));
    expect(admit(today, "quiver:tool_error:bbbb", now, 2)).toBe("capped");
    // Yesterday's reports do not count toward today's cap.
    expect(admit(today.map((t) => ({ ...t, at: at(11) })), "quiver:tool_error:bbbb", now, 2)).toBe("ok");
  });

  it("remembers without mutating and drops records past 7 days", () => {
    const old = [{ fingerprint: "old-fingerprint", at: at(24 * 9), outcome: "filed" }];
    const next = remember(old, { fingerprint: "new-fingerprint", outcome: "asked" }, now);
    expect(old).toHaveLength(1);
    expect(next).toEqual([{ fingerprint: "new-fingerprint", at: now.toISOString(), outcome: "asked" }]);
  });

  it("persists to a file and survives a corrupt one", () => {
    const path = join(tmp, "runs", "bug-reports.json");
    const store = new FileBugStore(path);
    expect(store.read()).toEqual([]);
    store.write([{ fingerprint: "a-fingerprint", at: now.toISOString(), outcome: "filed" }]);
    expect(new FileBugStore(path).read()).toHaveLength(1);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ reports: [{ fingerprint: "a-fingerprint" }] });
    writeFileSync(path, "{not json");
    expect(store.read()).toEqual([]);
    const mem = new MemoryBugStore();
    mem.write([{ fingerprint: "b-fingerprint", at: now.toISOString(), outcome: "filed" }]);
    expect(mem.read()).toHaveLength(1);
  });
});

describe("fallback", () => {
  it("links to the matching public repo with the report prefilled and never a token", () => {
    expect(issueRepo("quiver")).toBe("built-for-devs/quiver");
    expect(issueRepo("artemis")).toBe("built-for-devs/artemis");
    expect(issueRepo("artemis-agent")).toBe("built-for-devs/artemis-agent");
    expect(issueRepo("unknown")).toBe("built-for-devs/artemis-agent");
    const url = new URL(
      newIssueUrl({ title: "save_artifact returned an unexpected error", area: "quiver", kind: "tool_error", tool: "save_artifact", error: "x".repeat(4000), details: "y".repeat(8000), fingerprint: "quiver:tool_error:0123456789abcdef" }),
    );
    expect(url.origin + url.pathname).toBe("https://github.com/built-for-devs/quiver/issues/new");
    expect(url.searchParams.get("title")).toBe("save_artifact returned an unexpected error");
    expect(url.searchParams.get("body")).toContain("quiver:tool_error:0123456789abcdef");
    expect(url.searchParams.get("labels")).toBe("bug");
    expect(url.toString().length).toBeLessThan(8000);
  });
});
