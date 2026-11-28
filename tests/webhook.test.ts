import { describe, expect, it, vi } from "vitest";
import { pollRepos } from "../src/triggers/poll.ts";
import { acceptDeployWebhook, handleDeployWebhook, parseDeployEvent, processDeployEvent, sign, verifySignature } from "../src/triggers/webhook.ts";
import { GitHubConnector } from "../src/connectors/github.ts";
import { fakeQuiver, makeConfig } from "./helpers.ts";

const secret = "a-very-long-deploy-secret";
const config = makeConfig({ watch: { repos: ["acme/product"], deployHookSecret: secret } });

const push = JSON.stringify({ ref: "refs/heads/main", after: "abc123", repository: { full_name: "acme/product" } });

describe("GitHub signature verification", () => {
  it("accepts the HMAC-SHA256 of the raw body and rejects anything else", () => {
    // Test vector from https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
    expect(sign("It's a Secret to Everybody", "Hello, World!")).toBe("sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17");
    const header = sign(secret, push);
    expect(verifySignature(secret, push, header)).toBe(true);
    expect(verifySignature(secret, push + " ", header)).toBe(false);
    expect(verifySignature(secret, push, header.replace("sha256=", "sha1="))).toBe(false);
    expect(verifySignature(secret, push, "sha256=00")).toBe(false);
    expect(verifySignature(undefined, push, header)).toBe(false);
    expect(verifySignature(secret, push, null)).toBe(false);
  });
});

describe("deploy event parsing", () => {
  it("reads push, merged pull request, deployment status and generic bodies", () => {
    expect(parseDeployEvent("push", JSON.parse(push), "main")).toEqual({ repo: "acme/product", sha: "abc123", kind: "push", ref: "refs/heads/main" });
    expect(parseDeployEvent("push", { ref: "refs/heads/dev", after: "x", repository: { full_name: "a/b" } }, "main")).toBeNull();
    expect(
      parseDeployEvent("pull_request", { action: "closed", pull_request: { merged: true, merge_commit_sha: "m1", base: { ref: "main" } }, repository: { full_name: "a/b" } }, "main"),
    ).toMatchObject({ sha: "m1", kind: "merge" });
    expect(parseDeployEvent("pull_request", { action: "closed", pull_request: { merged: false }, repository: { full_name: "a/b" } }, "main")).toBeNull();
    expect(parseDeployEvent("deployment_status", { deployment_status: { state: "success" }, deployment: { sha: "d1" }, repository: { full_name: "a/b" } }, "main")).toMatchObject({ sha: "d1" });
    expect(parseDeployEvent("deployment_status", { deployment_status: { state: "failure" }, repository: { full_name: "a/b" } }, "main")).toBeNull();
    expect(parseDeployEvent(undefined, { repo: "a/b", sha: "g1" }, "main")).toMatchObject({ sha: "g1", kind: "deploy" });
    expect(parseDeployEvent("ping", { repository: { full_name: "a/b" } }, "main")).toBeNull();
    expect(parseDeployEvent("push", null, "main")).toBeNull();
  });
});

describe("/api/hooks/deploy", () => {
  it("runs change-pipeline once per SHA and marks it seen after success", async () => {
    const { fake, client } = await fakeQuiver();
    const run = vi.fn(async () => ({ status: "done" as const }));
    const req = { rawBody: push, headers: { "X-Hub-Signature-256": sign(secret, push), "X-GitHub-Event": "push" } };
    const first = await handleDeployWebhook(req, { config, quiver: async () => client, runChangePipeline: run });
    expect(first).toEqual({ status: 200, body: { sha: "abc123", run: "done" } });
    expect(fake.seen.get("deploy:acme/product")).toEqual(["abc123"]);
    const second = await handleDeployWebhook(req, { config, quiver: async () => client, runChangePipeline: run });
    expect(second.body).toEqual({ duplicate: true, sha: "abc123" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("accepts with 202 after verification and dedupe, before any pipeline work", async () => {
    const { client } = await fakeQuiver();
    const req = { rawBody: push, headers: { "x-hub-signature-256": sign(secret, push), "x-github-event": "push" } };
    const accepted = await acceptDeployWebhook(req, { config, quiver: async () => client });
    expect(accepted.result).toEqual({ status: 202, body: { accepted: true, sha: "abc123" } });
    expect(accepted.event).toMatchObject({ repo: "acme/product", sha: "abc123" });
  });

  it("keeps a SHA unseen when the run is refused because a lock is held, for the next poll to retry", async () => {
    const { fake, client } = await fakeQuiver();
    const event = { repo: "acme/product", sha: "abc123", kind: "push" as const };
    const out = await processDeployEvent(event, { quiver: async () => client, runChangePipeline: async () => ({ status: "refused" }) });
    expect(out).toEqual({ status: "refused", retry: true });
    expect(fake.seen.get("deploy:acme/product")).toBeUndefined();
    expect(await processDeployEvent(event, { quiver: async () => client, runChangePipeline: async () => ({ status: "done" }) })).toEqual({ status: "done", retry: false });
    expect(fake.seen.get("deploy:acme/product")).toEqual(["abc123"]);
  });

  it("does not mark a SHA seen when the run failed", async () => {
    const { fake, client } = await fakeQuiver();
    const req = { rawBody: push, headers: { "x-hub-signature-256": sign(secret, push), "x-github-event": "push" } };
    await handleDeployWebhook(req, { config, quiver: async () => client, runChangePipeline: async () => ({ status: "failed" }) });
    expect(fake.seen.get("deploy:acme/product")).toBeUndefined();
  });

  it("rejects bad signatures, bad JSON, unwatched repos and an unconfigured secret", async () => {
    const deps = { config, quiver: async () => { throw new Error("not reached"); }, runChangePipeline: async () => ({ status: "done" as const }) };
    expect((await handleDeployWebhook({ rawBody: push, headers: { "x-hub-signature-256": "sha256=bad" } }, deps)).status).toBe(401);
    expect((await handleDeployWebhook({ rawBody: "{", headers: { "x-hub-signature-256": sign(secret, "{") } }, deps)).status).toBe(400);
    const other = JSON.stringify({ ref: "refs/heads/main", after: "z", repository: { full_name: "acme/other" } });
    expect((await handleDeployWebhook({ rawBody: other, headers: { "x-hub-signature-256": sign(secret, other), "x-github-event": "push" } }, deps)).body).toMatchObject({ reason: "repo not watched" });
    const ping = JSON.stringify({ zen: "hi", repository: { full_name: "acme/product" } });
    expect((await handleDeployWebhook({ rawBody: ping, headers: { "x-hub-signature-256": sign(secret, ping), "x-github-event": "ping" } }, deps)).status).toBe(202);
    expect((await handleDeployWebhook({ rawBody: push, headers: {} }, { ...deps, config: makeConfig() })).status).toBe(503);
  });
});

describe("poll fallback", () => {
  it("records a baseline on first poll, then returns only unseen commits", async () => {
    const { fake, client } = await fakeQuiver();
    let commits = [{ sha: "c1", commit: { message: "one" } }];
    const github = new GitHubConnector({ token: "t", fetch: async () => Response.json(commits) });
    const first = await pollRepos({ github, quiver: client, repos: ["acme/product"], branch: "main" });
    expect(first.changes).toEqual([]);
    expect(first.markSeen).toEqual([{ source: "deploy:acme/product", keys: ["c1"] }]);
    fake.seen.set("deploy:acme/product", ["c1"]);
    commits = [{ sha: "c2", commit: { message: "two" } }, ...commits];
    const second = await pollRepos({ github, quiver: client, repos: ["acme/product"], branch: "main" });
    expect(second.changes.map((c) => c.sha)).toEqual(["c2"]);
    commits = [];
    expect((await pollRepos({ github, quiver: client, repos: ["acme/product"], branch: "main" })).changes).toEqual([]);
  });
});
