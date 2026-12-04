// Vercel function entry points (Web-standard Request/Response signature).
// GET /api/cron/<job>: a Vercel Schedule (or legacy cron) invocation, authorised by CRON_SECRET
// ("Bearer <secret>"). `?force=1` on an authorised call reruns a job that already ran today,
// for manual tests; it never overrides a live lock.
// POST /api/hooks/deploy: GitHub webhook. 503 while no deploy hook secret is configured; 401
// for a missing, malformed or wrong X-Hub-Signature-256. Answers 202 and runs change-pipeline
// after the response with waitUntil.
import { createHash, timingSafeEqual } from "node:crypto";
import { loadConfig } from "../../config.ts";
import { isPlaceholderSecret } from "./cron-secret.ts";
import { deployWebhook, runCarryoutCycle, runNamedJob, type Defer } from "../../runtime.ts";
import { BAD_SIGNATURE, HOOK_OFF, signatureWellFormed } from "../../triggers/webhook.ts";

/** Constant-time: both sides are hashed to equal length before comparing. */
export function cronAuthorized(header: string | null, secret: string | undefined): boolean {
  // An empty or placeholder secret ("undefined") authorises nothing.
  if (!secret || isPlaceholderSecret(secret) || header === null) return false;
  const digest = (s: string): Buffer => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

type WaitUntil = (promise: Promise<unknown>) => void;

/**
 * Vercel's waitUntil, read from the request context the runtime installs (what
 * @vercel/functions' waitUntil does): https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package#waituntil
 */
export function vercelWaitUntil(global: Record<symbol, unknown> = globalThis as unknown as Record<symbol, unknown>): WaitUntil | undefined {
  const ctx = (global[Symbol.for("@vercel/request-context")] as { get?: () => { waitUntil?: WaitUntil } } | undefined)?.get?.();
  return typeof ctx?.waitUntil === "function" ? ctx.waitUntil : undefined;
}

/** Runs the work after the response when waitUntil exists; otherwise before it, so it is not frozen mid-run. */
export function vercelDefer(waitUntil: WaitUntil | undefined = vercelWaitUntil()): Defer {
  return async ({ run }) => {
    if (waitUntil) waitUntil(run());
    else await run();
  };
}

export async function GET(request: Request): Promise<Response> {
  if (!cronAuthorized(request.headers.get("authorization"), process.env["CRON_SECRET"])) {
    return new Response("Unauthorized", { status: 401 });
  }
  const url = new URL(request.url);
  const job = url.pathname.split("/").filter(Boolean).pop() ?? "";
  const config = await loadConfig();
  if (job === "carryout") return Response.json(await runCarryoutCycle(config));
  const force = url.searchParams.get("force") === "1";
  const outcome = await runNamedJob(config, job, force ? { force } : {});
  return Response.json({ status: outcome.status, run_id: outcome.runId, reason: outcome.reason ?? null });
}

export async function POST(request: Request): Promise<Response> {
  const config = await loadConfig();
  // Off (no secret) is 503 whatever the request carries; only a bad signature is 401.
  if (!config.watch.deployHookSecret) return Response.json(HOOK_OFF.body, { status: HOOK_OFF.status });
  if (!signatureWellFormed(request.headers.get("x-hub-signature-256"))) return Response.json(BAD_SIGNATURE.body, { status: BAD_SIGNATURE.status });
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const result = await deployWebhook(config, { rawBody, headers }, { defer: vercelDefer() });
  return Response.json(result.body, { status: result.status });
}
