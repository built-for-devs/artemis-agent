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

export interface WebhookDeps {
  config: ArtemisConfig;
  quiver: () => Promise<QuiverClient>;
  /** Runs change-pipeline for the event; resolves after the run finished successfully. */
  runChangePipeline: (event: DeployEvent) => Promise<{ status: "done" | "failed" | "refused" }>;
}

export async function handleDeployWebhook(
  req: { rawBody: string; headers: Record<string, string | undefined> },
  deps: WebhookDeps,
): Promise<WebhookResult> {
  const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (!deps.config.watch.deployHookSecret) return { status: 503, body: { error: "watch.deployHookSecret is not configured" } };
  if (!verifySignature(deps.config.watch.deployHookSecret, req.rawBody, h["x-hub-signature-256"])) {
    return { status: 401, body: { error: "bad signature" } };
  }
  let body: unknown;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    return { status: 400, body: { error: "body is not JSON" } };
  }
  const event = parseDeployEvent(h["x-github-event"], body, deps.config.watch.branch);
  if (!event) return { status: 202, body: { ignored: true } };
  if (!deps.config.watch.repos.includes(event.repo)) return { status: 202, body: { ignored: true, reason: "repo not watched" } };
  const quiver = await deps.quiver();
  const source = `${DEPLOY_SOURCE_PREFIX}${event.repo}`;
  const seen = await quiver.lastSeen(source);
  if (seen.includes(event.sha)) return { status: 200, body: { duplicate: true, sha: event.sha } };
  const run = await deps.runChangePipeline(event);
  // mark_seen only after the run that used the SHA succeeded; a failed run is retried by the next delivery.
  if (run.status === "done") await quiver.markSeen(source, [event.sha]);
  return { status: 200, body: { sha: event.sha, run: run.status } };
}
