// Netlify function entry points. Scheduled functions have 30 seconds, so each one only
// enqueues: it POSTs a signed body to the background function, which has 15 minutes. The
// deploy hook answers 202 after verification and dedupe and enqueues change-pipeline the
// same way.
//
// The background call is signed with HMAC-SHA256 over "<timestamp>.<body>" (header
// X-Artemis-Timestamp, Unix ms) so a captured request cannot be replayed after 5 minutes,
// and the job it names must be a known job.
import { loadConfig } from "../../config.ts";
import type { FetchLike } from "../../connectors/http.ts";
import { DEFAULT_TIMEOUT_MS, timedFetch } from "../../connectors/http.ts";
import { jobsDirFor, loadJobs } from "../../jobs.ts";
import { deployWebhook, runCarryoutCycle, runDeployEvent, runNamedJob } from "../../runtime.ts";
import { BAD_SIGNATURE, HOOK_OFF, sign, signatureWellFormed, verifySignature, type DeployEvent } from "../../triggers/webhook.ts";

const BACKGROUND_PATH = "/.netlify/functions/artemis-run-background";
export const MAX_SKEW_MS = 5 * 60_000;
const CARRYOUT = "carryout";

export interface NetlifyDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  now?: () => Date;
  /** Known job names (defaults to the configured jobs folder). */
  jobNames?: () => Promise<string[]>;
  /** What the background function runs (defaults to the real runtime). */
  run?: (work: BackgroundWork, timing: { invocationStartedAt: number }) => Promise<void>;
}

export type BackgroundWork = { job: string } | { deploy: DeployEvent };

export function signTimestamped(secret: string, timestamp: string, body: string): string {
  return sign(secret, `${timestamp}.${body}`);
}

export function verifyTimestamped(secret: string | undefined, timestamp: string | null, body: string, signature: string | null, now: Date): boolean {
  if (!secret || !timestamp || !/^\d{10,16}$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() - Number(timestamp)) > MAX_SKEW_MS) return false;
  return verifySignature(secret, `${timestamp}.${body}`, signature);
}

async function postBackground(work: BackgroundWork, deps: NetlifyDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const secret = env["ARTEMIS_RUN_SECRET"];
  const base = env["URL"];
  if (!secret || !base) throw new Error("ARTEMIS_RUN_SECRET and URL must be set");
  const body = JSON.stringify({ ...work, at: (deps.now ?? (() => new Date()))().toISOString() });
  const timestamp = String((deps.now ?? (() => new Date()))().getTime());
  const res = await timedFetch(deps.fetch ?? fetch, DEFAULT_TIMEOUT_MS, "netlify")(`${base}${BACKGROUND_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Artemis-Timestamp": timestamp, "X-Hub-Signature-256": signTimestamped(secret, timestamp, body) },
    body,
  });
  return res.status;
}

export async function enqueue(job: string, deps: NetlifyDeps = {}): Promise<Response> {
  try {
    const status = await postBackground({ job }, deps);
    return new Response(null, { status: status === 202 ? 202 : 502 });
  } catch {
    return new Response(null, { status: 500 });
  }
}

function parseWork(raw: string, known: string[]): BackgroundWork | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b["job"] === "string") return b["job"] === CARRYOUT || known.includes(b["job"]) ? { job: b["job"] } : null;
  const d = b["deploy"] as Record<string, unknown> | undefined;
  if (d && typeof d["repo"] === "string" && typeof d["sha"] === "string" && ["push", "merge", "deploy"].includes(String(d["kind"]))) {
    return { deploy: { repo: d["repo"], sha: d["sha"], kind: d["kind"] as DeployEvent["kind"], ...(typeof d["ref"] === "string" ? { ref: d["ref"] } : {}) } };
  }
  return null;
}

const runReal = async (work: BackgroundWork, { invocationStartedAt }: { invocationStartedAt: number }): Promise<void> => {
  const config = await loadConfig();
  if ("deploy" in work) {
    if (!config.watch.repos.includes(work.deploy.repo)) return;
    await runDeployEvent(config, work.deploy, { invocationStartedAt });
  } else if (work.job === CARRYOUT) await runCarryoutCycle(config, { invocationStartedAt });
  else await runNamedJob(config, work.job, {}, { invocationStartedAt });
};

export async function runBackground(request: Request, deps: NetlifyDeps = {}): Promise<Response> {
  // The 15-minute limit counts from the background function's entry: loading jobs is part of it.
  const invocationStartedAt = (deps.now ?? (() => new Date()))().getTime();
  const raw = await request.text();
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();
  if (!verifyTimestamped(env["ARTEMIS_RUN_SECRET"], request.headers.get("x-artemis-timestamp"), raw, request.headers.get("x-hub-signature-256"), now)) {
    return new Response("Unauthorized", { status: 401 });
  }
  const known = await (deps.jobNames ?? (async () => [...(await loadJobs(jobsDirFor(await loadConfig()))).keys()]))();
  const work = parseWork(raw, known);
  if (!work) return new Response("Unknown job", { status: 400 });
  await (deps.run ?? runReal)(work, { invocationStartedAt });
  return new Response(null, { status: 202 });
}

export async function deployHook(request: Request, deps: NetlifyDeps = {}): Promise<Response> {
  const config = await loadConfig();
  // Off (no secret) is 503 whatever the request carries; only a bad signature is 401.
  if (!config.watch.deployHookSecret) return Response.json(HOOK_OFF.body, { status: HOOK_OFF.status });
  if (!signatureWellFormed(request.headers.get("x-hub-signature-256"))) return Response.json(BAD_SIGNATURE.body, { status: BAD_SIGNATURE.status });
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const result = await deployWebhook(config, { rawBody, headers }, {
    defer: async ({ event }) => {
      const status = await postBackground({ deploy: event }, deps);
      if (status !== 202) throw new Error(`background function answered ${status}`);
    },
  });
  return Response.json(result.body, { status: result.status });
}
