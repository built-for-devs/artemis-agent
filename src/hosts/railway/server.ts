// Railway entry point: one persistent process serving the deploy webhook and running the
// in-process scheduler. Start command: node dist/src/hosts/railway/server.js in the agent's
// checkout, or node node_modules/artemis-agent/dist/src/hosts/railway/server.js in a client repo.
import { createServer } from "node:http";
import { loadConfig } from "../../config.ts";
import { jobsDirFor, loadJobs } from "../../jobs.ts";
import { deployWebhook, runCarryoutCycle, runNamedJob } from "../../runtime.ts";
import { railwayHandler } from "./http.ts";
import { dueEntries, SerialQueue } from "./scheduler.ts";

const config = await loadConfig();
const jobs = await loadJobs(jobsDirFor(config));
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

// Accepted deploy deliveries run on the same serial queue as scheduled jobs, after the 202.
const server = createServer(
  railwayHandler({
    webhook: (req, defer) => deployWebhook(config, req, { jobs, defer }),
    defer: ({ event, run }) => {
      const queued = queue.push(`deploy:${event.sha}`, run, (err) => log("deploy.error", { sha: event.sha, error: err instanceof Error ? err.message : String(err) }));
      if (!queued) log("deploy.skip", { sha: event.sha, reason: "already queued" });
    },
    log,
  }),
);

const port = Number(process.env["PORT"] ?? 3000);
server.listen(port, () => log("server.listening", { port, jobs: [...jobs.keys()] }));
// Align ticks to the start of each minute.
setTimeout(() => {
  tick();
  setInterval(tick, 60_000);
}, 60_000 - (Date.now() % 60_000));
