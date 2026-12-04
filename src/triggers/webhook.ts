// /api/hooks/deploy: accepts GitHub merge and deploy events (and any deploy notifier that
// signs its body the same way), verifies X-Hub-Signature-256, dedupes by SHA through
// Quiver's last_seen / mark_seen, and runs change-pipeline.
// Signature: "sha256=" + hex HMAC-SHA256 of the raw body with the shared secret.
// https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ArtemisConfig } from "../config.ts";
import type { QuiverClient } from "../quiver/client.ts";

export const DEPLOY_SOURCE_PREFIX = "deploy:";

export function sign(secret: string, rawBody: string | Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

const SIGNATURE_SHAPE = /^sha256=[0-9a-f]{64}$/;

/**
 * Whether the signature header has the shape GitHub sends. Hosts check this before loading the
 * config (where the secret lives), so unsigned or garbled requests are refused without that work.
 */
export function signatureWellFormed(header: string | null | undefined): boolean {
  return typeof header === "string" && SIGNATURE_SHAPE.test(header);
}

/** The 503 answer while the hook is off: no deploy hook secret is configured. */
export const HOOK_OFF: WebhookResult = Object.freeze({
  status: 503,
  body: Object.freeze({ error: "the deploy hook is off: set a deploy hook secret (watch.deployHookSecret; DEPLOY_HOOK_SECRET in a gtm-stack repo) to turn it on" }),
});

/** The 401 answer for a delivery whose signature header is missing or malformed. */
export const BAD_SIGNATURE: WebhookResult = Object.freeze({ status: 401, body: Object.freeze({ error: "bad signature" }) });

export function verifySignature(secret: string | undefined, rawBody: string | Buffer, header: string | null | undefined): boolean {
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(sign(secret, rawBody));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export interface DeployEvent {
  repo: string;
  sha: string;
  kind: "push" | "merge" | "deploy";
  ref?: string;
}

/** Extracts repo and SHA from a GitHub event, or from a generic { repo, sha } deploy body. */
export function parseDeployEvent(eventName: string | null | undefined, body: unknown, branch: string): DeployEvent | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, any>;
  const repo: string | undefined = b["repository"]?.["full_name"] ?? (typeof b["repo"] === "string" ? b["repo"] : undefined);
  if (!repo) return null;
  switch (eventName) {
    case "push": {
      // https://docs.github.com/en/webhooks/webhook-events-and-payloads#push
      const ref = String(b["ref"] ?? "");
      if (ref !== `refs/heads/${branch}` || b["deleted"] === true || typeof b["after"] !== "string") return null;
      return { repo, sha: b["after"], kind: "push", ref };
    }
    case "pull_request": {
      // https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request
      const pr = b["pull_request"];
      if (b["action"] !== "closed" || pr?.["merged"] !== true || pr?.["base"]?.["ref"] !== branch) return null;
      return { repo, sha: String(pr["merge_commit_sha"]), kind: "merge", ref: branch };
    }
    case "deployment_status": {
      // https://docs.github.com/en/webhooks/webhook-events-and-payloads#deployment_status
      if (b["deployment_status"]?.["state"] !== "success") return null;
      return { repo, sha: String(b["deployment"]?.["sha"]), kind: "deploy" };
    }
    case "ping":
      return null;
    default:
      return typeof b["sha"] === "string" ? { repo, sha: b["sha"], kind: "deploy" } : null;
  }
}

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

export interface AcceptDeps {
  config: ArtemisConfig;
  quiver: () => Promise<QuiverClient>;
}

export interface WebhookDeps extends AcceptDeps {
  /** Runs change-pipeline for the event; resolves after the run finished successfully. */
  runChangePipeline: (event: DeployEvent) => Promise<{ status: "done" | "failed" | "refused" }>;
}

/** Quiver sources are lowercase slugs. */
export function deploySource(repo: string): string {
  return `${DEPLOY_SOURCE_PREFIX}${repo.toLowerCase()}`;
}

/**
 * Verification and dedupe only: the response is ready before any pipeline work starts. An
 * accepted delivery carries the event for the host to run after responding.
 */
export async function acceptDeployWebhook(
  req: { rawBody: string; headers: Record<string, string | undefined> },
  deps: AcceptDeps,
): Promise<{ result: WebhookResult; event?: DeployEvent }> {
  const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (!deps.config.watch.deployHookSecret) return { result: HOOK_OFF };
  if (!verifySignature(deps.config.watch.deployHookSecret, req.rawBody, h["x-hub-signature-256"])) {
    return { result: BAD_SIGNATURE };
  }
  let body: unknown;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    return { result: { status: 400, body: { error: "body is not JSON" } } };
  }
  const event = parseDeployEvent(h["x-github-event"], body, deps.config.watch.branch);
  if (!event) return { result: { status: 202, body: { ignored: true } } };
  if (!deps.config.watch.repos.includes(event.repo)) return { result: { status: 202, body: { ignored: true, reason: "repo not watched" } } };
  const quiver = await deps.quiver();
  const { seen } = await quiver.lastSeen(deploySource(event.repo), [event.sha]);
  if (seen.includes(event.sha)) return { result: { status: 200, body: { duplicate: true, sha: event.sha } } };
  return { result: { status: 202, body: { accepted: true, sha: event.sha } }, event };
}

/**
 * Runs change-pipeline for an accepted event. mark_seen only after the run succeeded: a failed
 * run is retried by the next delivery, and a run refused because the job's lock is held keeps
 * the SHA unseen so the next poll picks it up.
 */
export async function processDeployEvent(event: DeployEvent, deps: Omit<WebhookDeps, "config">): Promise<{ status: "done" | "failed" | "refused"; retry: boolean }> {
  const run = await deps.runChangePipeline(event);
  if (run.status === "done") await (await deps.quiver()).markSeen(deploySource(event.repo), [event.sha]);
  return { status: run.status, retry: run.status !== "done" };
}

/** Accept and run inline (the CLI and tests); hosts respond first and run after. */
export async function handleDeployWebhook(
  req: { rawBody: string; headers: Record<string, string | undefined> },
  deps: WebhookDeps,
): Promise<WebhookResult> {
  const accepted = await acceptDeployWebhook(req, deps);
  if (!accepted.event) return accepted.result;
  const run = await processDeployEvent(accepted.event, deps);
  return { status: 200, body: { sha: accepted.event.sha, run: run.status } };
}
