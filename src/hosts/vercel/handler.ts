// Vercel function entry points (Web-standard Request/Response signature).
// GET /api/cron/<job>: Vercel cron invocation, authorised by CRON_SECRET ("Bearer <secret>").
// POST /api/hooks/deploy: GitHub webhook, authorised by X-Hub-Signature-256.
import { loadConfig } from "../../config.ts";
import { runCarryoutCycle, deployWebhook, runNamedJob } from "../../runtime.ts";

export function cronAuthorized(header: string | null, secret: string | undefined): boolean {
  return Boolean(secret) && header === `Bearer ${secret}`;
}

export async function GET(request: Request): Promise<Response> {
  if (!cronAuthorized(request.headers.get("authorization"), process.env["CRON_SECRET"])) {
    return new Response("Unauthorized", { status: 401 });
  }
  const job = new URL(request.url).pathname.split("/").filter(Boolean).pop() ?? "";
  const config = await loadConfig();
  if (job === "carryout") return Response.json(await runCarryoutCycle(config));
  const outcome = await runNamedJob(config, job);
  return Response.json({ status: outcome.status, run_id: outcome.runId, reason: outcome.reason ?? null });
}

export async function POST(request: Request): Promise<Response> {
  const config = await loadConfig();
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const result = await deployWebhook(config, { rawBody, headers });
  return Response.json(result.body, { status: result.status });
}
