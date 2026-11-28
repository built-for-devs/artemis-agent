import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runCarryout } from "../src/carryout/index.ts";
import { Outbound } from "../src/connectors/index.ts";
import { defineJob } from "../src/job.ts";
import { runJob } from "../src/runner/index.ts";
import { canonicalJson, payloadHash, sealPayload } from "../src/runner/outbound.ts";
import { MemorySink } from "../src/telemetry/logger.ts";
import { factoryFor, fakeQuiver, finish, fixedNow, judge, makeConfig, PLUGIN, ROOT, ScriptedAdapter, text } from "./helpers.ts";

afterAll(() => rmSync(join(ROOT, "runs-test"), { recursive: true, force: true }));

const job = (tools: string[]) =>
  defineJob({ name: "demo-post-job", skill: "demo-post", audience: "platform-engineers", schedule: "daily 07:00", tools: ["quiver.read", ...tools], timeoutSec: 60, hosted: true });

const connectors = { github: "ghp_123456789012345678901234", email: "re_123456789012345678", emailFrom: "team@relaywire.dev", emailLists: { partners: ["Ana@Partner.dev"] } };

async function runWith(decision: Record<string, unknown>, tools: string[], fetch?: (url: string, init?: RequestInit) => Promise<Response>) {
  const { fake, client } = await fakeQuiver();
  fake.ws.context["team"] = { lead: "Lead <lead@relaywire.dev>" };
  const adapter = new ScriptedAdapter([finish({ output: "Post body", artifact_id: "artifact_9", decisions: [decision] }), judge([5, 5]), text("1. fine")]);
  const config = makeConfig({ connectors: connectors as never, watch: { repos: ["acme/app"], siteRepos: ["acme/site"] } });
  const out = await runJob(
    { job: job(tools), force: true },
    { config, quiver: client, plugin: PLUGIN, adapterFactory: factoryFor(adapter), sink: new MemorySink(), now: fixedNow(), env: {}, ...(fetch ? { fetch } : {}) },
  );
  return { fake, client, out, config };
}

const email = (to: string[]) => ({
  type: "yes_no",
  question: "Send the note?",
  summary: "Model's own summary.",
  action: { skill: "demo-post", params: { connector: "email", op: "send", to, subject: "Hello partners", text: "The full email text, every word of it." } },
});

describe("outbound decisions: what is approved is what is shown", () => {
  it("hashes the canonical params and renders the full payload into the summary", async () => {
    const { fake } = await runWith(email(["ana@partner.dev", "lead@relaywire.dev"]), ["email.send"]);
    const d = fake.decisions.find((x) => x.type === "yes_no")!;
    const params = (d["action"] as { params: Record<string, unknown> }).params;
    const { payload_sha256, ...rest } = params;
    expect(payload_sha256).toBe(createHash("sha256").update(canonicalJson(rest)).digest("hex"));
    expect(payload_sha256).toBe(payloadHash(params));
    const summary = String(d["summary"]);
    for (const part of ["ana@partner.dev", "lead@relaywire.dev", "Hello partners", "The full email text, every word of it.", String(payload_sha256)]) expect(summary).toContain(part);
    expect(summary).toContain("Model's own summary.");
    expect(summary.indexOf("ana@partner.dev")).toBeLessThan(summary.indexOf("Model's own summary."));
  });

  it("refuses recipients that are not configured or in Quiver, and connectors the job did not declare", async () => {
    for (const [decision, tools, why] of [
      [email(["stranger@else.dev"]), ["email.send"], /stranger@else.dev/],
      [email(["ana@partner.dev"]), [], /email.send/],
      [{ ...email(["ana@partner.dev"]), action: { skill: "demo-post", params: { connector: "slack", op: "post", text: "x" } } }, ["email.send"], /slack/],
    ] as const) {
      const { fake } = await runWith(decision, [...tools]);
      expect(fake.decisions.some((x) => Boolean((x["action"] as { params?: Record<string, unknown> } | undefined)?.params?.["connector"]))).toBe(false);
      const refused = fake.decisions.find((x) => x.type === "answer")!;
      expect(String(refused["question"])).toMatch(why);
    }
  });

  it("allows GitHub pull requests only to configured repos and never under .github/, and summarises the diff", async () => {
    const pr = (repo: string, path: string) => ({
      type: "yes_no",
      question: "Open the docs PR?",
      action: { skill: "demo-post", params: { connector: "github", op: "pull_request", repo, title: "Docs: replay", body: "Adds the replay page.", branch: "model-picked", files: [{ path, content: "line one\nline two\n" }] } },
    });
    for (const [repo, path] of [
      ["other/repo", "docs/replay.md"],
      ["acme/site", ".github/workflows/ci.yml"],
      ["acme/site", "docs/../.github/x.yml"],
      ["acme/site", "/etc/passwd"],
    ] as const) {
      const { fake } = await runWith(pr(repo, path), ["github.pullRequest"]);
      expect(fake.decisions.filter((x) => x.type === "yes_no"), `${repo} ${path}`).toHaveLength(0);
    }
    const fetch = vi.fn(async (url: string) =>
      url.includes("/contents/docs/replay.md") ? Response.json({ content: Buffer.from("line one\nold line\n").toString("base64"), encoding: "base64" }) : new Response("{}", { status: 404 }),
    );
    const { fake } = await runWith(pr("acme/site", "docs/replay.md"), ["github.pullRequest"], fetch);
    const d = fake.decisions.find((x) => x.type === "yes_no")!;
    const summary = String(d["summary"]);
    for (const part of ["acme/site", "artemis/decision-", "docs/replay.md", "+1", "-1", "Docs: replay", "Adds the replay page."]) expect(summary).toContain(part);
    expect(summary).not.toContain("model-picked");
    expect((d["action"] as { params: Record<string, unknown> }).params["branch"]).toBeUndefined();
  });

  it("carry-out refuses a payload whose hash is missing or does not match, and never calls the connector", async () => {
    const { fake, client } = await fakeQuiver({ now: fixedNow() });
    const sealed = sealPayload({ connector: "x", op: "post", text: "approved text" });
    const tampered = await client.createDecision({ type: "yes_no", question: "Post?", idempotency_key: "a", created_by: "artemis:x", action: { skill: "s", params: { ...sealed, text: "changed text" } } });
    const unsealed = await client.createDecision({ type: "yes_no", question: "Post?", idempotency_key: "b", created_by: "artemis:x", action: { skill: "s", params: { connector: "x", op: "post", text: "no hash" } } });
    const good = await client.createDecision({ type: "yes_no", question: "Post?", idempotency_key: "c", created_by: "artemis:x", action: { skill: "s", params: sealed } });
    for (const [i, id] of [tampered, unsealed, good].entries()) fake.answer(id, { choice: "yes" }, `2026-11-27T09:0${i}:00Z`);
    const posted: string[] = [];
    const outbound = new Outbound({
      config: makeConfig({ connectors: { x: "x_token_123456" } }),
      fetch: async (_url, init) => {
        posted.push(JSON.parse(String(init?.body)).text);
        return Response.json({ data: { id: "1" } }, { status: 201 });
      },
    });
    const summary = await runCarryout({ quiver: client, outbound, rerunSkill: async () => ({}), sleep: async () => undefined, now: fixedNow() });
    expect(posted).toEqual(["approved text"]);
    expect(summary.failed).toEqual([tampered, unsealed]);
    expect(String(fake.decisions.find((x) => x.id === tampered)!["error"])).toMatch(/does not match/);
    expect(String(fake.decisions.find((x) => x.id === unsealed)!["error"])).toMatch(/payload_sha256/);
    expect(summary.newDecisions).toHaveLength(2);
  });
});
