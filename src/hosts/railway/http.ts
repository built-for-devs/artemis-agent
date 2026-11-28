// Railway's HTTP side: /health and /api/hooks/deploy. The body is capped at 1 MB before the
// signature is checked, errors answer a generic body (details go to the log), and an accepted
// delivery is queued in-process so the response goes out first.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Defer } from "../../runtime.ts";
import type { WebhookResult } from "../../triggers/webhook.ts";

export const MAX_BODY_BYTES = 1024 * 1024;

export class BodyTooLargeError extends Error {}

/** Reads the request body, rejecting as soon as it passes `limit` bytes. */
export function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyTooLargeError(`body over ${limit} bytes`));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new BodyTooLargeError(`body over ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export interface RailwayHttpDeps {
  webhook: (req: { rawBody: string; headers: Record<string, string | undefined> }, defer: Defer) => Promise<WebhookResult>;
  defer: Defer;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export function railwayHandler(deps: RailwayHttpDeps): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: true });
    if (req.method !== "POST" || req.url !== "/api/hooks/deploy") return json(res, 404, { error: "not found" });
    readBody(req)
      .then(async (rawBody) => {
        const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v]));
        const r = await deps.webhook({ rawBody, headers }, deps.defer);
        json(res, r.status, r.body);
      })
      .catch((err: unknown) => {
        if (err instanceof BodyTooLargeError) return json(res, 413, { error: "payload too large" });
        deps.log("webhook.error", { error: err instanceof Error ? err.message : String(err) });
        json(res, 500, { error: "internal error" });
      });
  };
}
