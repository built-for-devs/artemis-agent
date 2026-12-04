// Vercel function entry points (Web-standard Request/Response signature).
// GET /api/cron/<job>: a Vercel Schedule (or legacy cron) invocation, authorised by CRON_SECRET
// ("Bearer <secret>"). `?force=1` on an authorised call reruns a job that already ran today,
// for manual tests; it never overrides a live lock. `?force=1&retry=<decision id>` is carry-out
// starting a failed run's retry: it reads the replay (deploy event, audience) from that decision,
// answers 202 and runs the job after the response, in this invocation.
// POST /api/hooks/deploy: GitHub webhook. 503 while no deploy hook secret is configured; 401
// for a missing, malformed or wrong X-Hub-Signature-256. Answers 202 and runs change-pipeline
// after the response with waitUntil.
import { createHash, timingSafeEqual } from "node:crypto";
import { loadConfig } from "../../config.ts";
import { isPlaceholderSecret } from "./cron-secret.ts";
import { connectQuiver, deployWebhook, retryReplay, runCarryoutCycle, runNamedJob, type Defer } from "../../runtime.ts";
import { errorMessage } from "../../errors.ts";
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
  // Vercel's function limit counts from here: loading the config and connecting to Quiver are part of it.
  const invocationStartedAt = Date.now();
  if (!cronAuthorized(request.headers.get("authorization"), process.env["CRON_SECRET"])) {
    return new Response("Unauthorized", { status: 401 });
  }
  const url = new URL(request.url);
  const job = url.pathname.split("/").filter(Boolean).pop() ?? "";
  const config = await loadConfig();
  if (job === "carryout") return Response.json(await runCarryoutCycle(config, { invocationStartedAt }));
  const force = url.searchParams.get("force") === "1";
  const retry = url.searchParams.get("retry");
  if (force && retry) return startRetry(config, job, retry, invocationStartedAt);
  const outcome = await runNamedJob(config, job, force ? { force } : {}, { invocationStartedAt });
  return Response.json({ status: outcome.status, run_id: outcome.runId, reason: outcome.reason ?? null });
}

/**
 * A dispatched retry. Answers before the job runs, so carry-out isn't held for the job's length:
 * - 503 without waitUntil (the job can't run after the response); carry-out then runs it itself,
 * - 422 when the decision isn't a run-failure decision,
 * - 409 { reason: "paused" | "locked" } when run_started would refuse it now,
 * - 202 otherwise, and the job runs after the response. Carry-out confirms it by its run.
 */
async function startRetry(config: Awaited<ReturnType<typeof loadConfig>>, job: string, decisionId: string, invocationStartedAt: number): Promise<Response> {
  if (decisionId.length > 200) return Response.json({ error: "retry: decision id too long" }, { status: 400 });
  const waitUntil = vercelWaitUntil();
  if (!waitUntil) return Response.json({ error: "retry: no waitUntil, so the job can't run after the response" }, { status: 503 });
  let replay: Awaited<ReturnType<typeof retryReplay>>;
  const quiver = await connectQuiver(config);
  try {
    try {
      replay = await retryReplay(decisionId, job, { quiver });
    } catch (err) {
      return Response.json({ error: `retry: ${errorMessage(err)}` }, { status: 422 });
    }
    const refusal = await wouldRefuse(quiver, job);
    if (refusal) return Response.json({ status: "refused", reason: refusal }, { status: 409 });
  } finally {
    await quiver.close();
  }
  waitUntil(
    // The job runs in this same invocation, after the response: the limit counts from its entry.
    runNamedJob(config, job, { force: true, ...replay }, { invocationStartedAt }).then(
      () => undefined,
      (err: unknown) => process.stderr.write(`${JSON.stringify({ event: "retry.failed", job, decision_id: decisionId, error: errorMessage(err) })}\n`),
    ),
  );
  return Response.json({ status: "accepted", job, decision_id: decisionId }, { status: 202 });
}

/** What run_started would refuse a forced run for right now: a pause, or a live lock. */
async function wouldRefuse(quiver: Awaited<ReturnType<typeof connectQuiver>>, job: string): Promise<"paused" | "locked" | null> {
  const jobs = await quiver.listJobs();
  if (jobs.some((j) => j.job === job && j.paused)) return "paused";
  const running = await quiver.listRuns({ job, status: "running", limit: 5 });
  const now = Date.now();
  return running.some((r) => Date.parse(String(r["lock_until"] ?? "")) > now) ? "locked" : null;
}

export async function POST(request: Request): Promise<Response> {
  const invocationStartedAt = Date.now();
  const config = await loadConfig();
  // Off (no secret) is 503 whatever the request carries; only a bad signature is 401.
  if (!config.watch.deployHookSecret) return Response.json(HOOK_OFF.body, { status: HOOK_OFF.status });
  if (!signatureWellFormed(request.headers.get("x-hub-signature-256"))) return Response.json(BAD_SIGNATURE.body, { status: BAD_SIGNATURE.status });
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const result = await deployWebhook(config, { rawBody, headers }, { defer: vercelDefer(), invocationStartedAt });
  return Response.json(result.body, { status: result.status });
}
