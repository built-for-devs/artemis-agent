// Netlify function entry points. Scheduled functions have 30 seconds, so each one only
// enqueues: it POSTs a signed body to the background function, which has 15 minutes.
import { loadConfig } from "../../config.ts";
import { deployWebhook, runCarryoutCycle, runNamedJob } from "../../runtime.ts";
import { sign, verifySignature } from "../../triggers/webhook.ts";

const BACKGROUND_PATH = "/.netlify/functions/artemis-run-background";

export async function enqueue(job: string): Promise<Response> {
  const secret = process.env["ARTEMIS_RUN_SECRET"];
  const base = process.env["URL"];
  if (!secret || !base) return new Response("ARTEMIS_RUN_SECRET and URL must be set", { status: 500 });
  const body = JSON.stringify({ job, at: new Date().toISOString() });
  const res = await fetch(`${base}${BACKGROUND_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sign(secret, body) },
    body,
  });
  return new Response(null, { status: res.status === 202 ? 202 : 502 });
}

export async function runBackground(request: Request): Promise<Response> {
  const raw = await request.text();
  if (!verifySignature(process.env["ARTEMIS_RUN_SECRET"], raw, request.headers.get("x-hub-signature-256"))) {
    return new Response("Unauthorized", { status: 401 });
  }
  const { job } = JSON.parse(raw) as { job: string };
  const config = await loadConfig();
  if (job === "carryout") await runCarryoutCycle(config);
  else await runNamedJob(config, job);
  return new Response(null, { status: 202 });
}

export async function deployHook(request: Request): Promise<Response> {
  const config = await loadConfig();
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const result = await deployWebhook(config, { rawBody, headers });
  return Response.json(result.body, { status: result.status });
}
