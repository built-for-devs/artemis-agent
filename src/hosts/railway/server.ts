// Railway entry point: one persistent process serving the deploy webhook and running the
// in-process scheduler. Start command: node dist/src/hosts/railway/server.js
import { createServer } from "node:http";
import { loadConfig } from "../../config.ts";
import { loadJobs } from "../../jobs.ts";
import { deployWebhook, runCarryoutCycle, runNamedJob } from "../../runtime.ts";
import { dueEntries, SerialQueue } from "./scheduler.ts";

const config = await loadConfig();
const jobs = await loadJobs();
const queue = new SerialQueue();
const log = (event: string, fields: Record<string, unknown> = {}): void => {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`);
};

function tick(): void {
  for (const entry of dueEntries(config, jobs.values(), new Date())) {
    const queued = queue.push(
      entry.name,
      async () => {
        log("scheduler.start", { entry: entry.name });
        const res = entry.name === "carryout" ? await runCarryoutCycle(config, { jobs }) : await runNamedJob(config, entry.name, {}, { jobs });
        log("scheduler.end", { entry: entry.name, status: res.status });
      },
      (err) => log("scheduler.error", { entry: entry.name, error: err instanceof Error ? err.message : String(err) }),
    );
    if (!queued) log("scheduler.skip", { entry: entry.name, reason: "already queued" });
  }
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/hooks/deploy") {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v]));
      deployWebhook(config, { rawBody: Buffer.concat(chunks).toString("utf8"), headers }, { jobs })
        .then((r) => res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body)))
        .catch((err: unknown) => res.writeHead(500).end(err instanceof Error ? err.message : String(err)));
    });
    return;
  }
  res.writeHead(404).end();
});

const port = Number(process.env["PORT"] ?? 3000);
server.listen(port, () => log("server.listening", { port, jobs: [...jobs.keys()] }));
// Align ticks to the start of each minute.
setTimeout(() => {
  tick();
  setInterval(tick, 60_000);
}, 60_000 - (Date.now() % 60_000));
