// Carry-out: answered decisions → actions. One decision at a time, in order of answer,
// never in parallel; one connector at a time. A 429 backs off 1 then 5 minutes, then stops
// that connector and leaves its decisions answered for the next cycle. Per-connector
// ceilings (adapters/<name>/limits.ts) are counted from decisions completed in Quiver,
// so no state is kept between cycles.
import { LIMITS } from "../adapters/index.ts";
import type { ConnectorName, Outbound } from "../connectors/index.ts";
import { AuthError, errorMessage, QuiverUnreachableError } from "../errors.ts";
import type { Decision, QuiverClient } from "../quiver/client.ts";
import type { RunLog } from "../telemetry/logger.ts";
import { RateLimitStop, withBackoff, type Sleep } from "./backoff.ts";
import { planFor, type CarryPlan } from "./route.ts";

export interface CarryoutDeps {
  quiver: QuiverClient;
  outbound: Outbound;
  /** Runs a skill with the decision's answer as input; returns the result URL when there is one. */
  rerunSkill: (skill: string, inputs: Record<string, unknown>, decision: Decision) => Promise<{ resultUrl?: string }>;
  sleep: Sleep;
  now: () => Date;
  log?: RunLog;
  /** Wraps each action in a telemetry span. */
  span?: <T>(name: string, attrs: Record<string, string>, fn: () => Promise<T>) => Promise<T>;
}

export interface CarryoutSummary {
  done: string[];
  declined: string[];
  failed: string[];
  deferred: { id: string; connector: ConnectorName; reason: string }[];
  newDecisions: string[];
}

const DAY_MS = 86_400_000;

export function waitNote(d: Decision, now: Date, reason?: string): string | undefined {
  if (!d.answered_at) return undefined;
  const waited = now.getTime() - Date.parse(d.answered_at);
  if (!(waited > DAY_MS)) return undefined;
  const hours = Math.round(waited / 3_600_000);
  return `Carried out ${hours}h after it was answered${reason ? `: ${reason}` : ": the agent's carry-out had not run or was held by connector limits"}.`;
}

export async function runCarryout(deps: CarryoutDeps): Promise<CarryoutSummary> {
  const { quiver, outbound, log } = deps;
  const span = deps.span ?? (async (_n, _a, fn) => fn());
  const summary: CarryoutSummary = { done: [], declined: [], failed: [], deferred: [], newDecisions: [] };
  const answered = (await quiver.listDecisions({ status: "answered" })).sort((a, b) =>
    String(a.answered_at ?? a.created_at ?? "").localeCompare(String(b.answered_at ?? b.created_at ?? "")),
  );
  log?.event("carryout.start", { answered: answered.length });

  const stopped = new Map<ConnectorName, string>();
  const usage = new Map<ConnectorName, number>();

  const used = async (connector: ConnectorName): Promise<number> => {
    const cached = usage.get(connector);
    if (cached !== undefined) return cached;
    const limit = LIMITS[connector];
    const since = new Date(deps.now().getTime() - limit.windowMinutes * 60_000).toISOString();
    const done = await quiver.listDecisions({ status: "done", since });
    const count = done.filter((d) => d.action?.params?.["connector"] === connector && Boolean(d.result_url)).length;
    usage.set(connector, count);
    return count;
  };

  const fail = async (d: Decision, error: string): Promise<void> => {
    summary.failed.push(d.id);
    log?.event("carryout.failed", { decision_id: d.id, error }, "error");
    await quiver.completeDecision({ id: d.id, error });
    const id = await quiver.createDecision({
      type: "answer",
      question: `Carrying out decision ${d.id} ("${d.question}") failed: ${error}. What should the agent do?`,
      reason: error,
      idempotency_key: `carryout:${d.id}:failure`,
      created_by: "artemis:carryout",
      ...(d.action ? { action: d.action } : {}),
    });
    summary.newDecisions.push(id);
  };

  for (const d of answered) {
    const plan: CarryPlan = planFor(d);
    try {
      switch (plan.kind) {
        case "complete_no":
          await quiver.completeDecision({ id: d.id, ...noteFor(d, deps.now()) });
          summary.declined.push(d.id);
          break;
        case "invalid":
          await fail(d, plan.reason);
          break;
        case "resume_job":
          await quiver.resumeJob(plan.job);
          await quiver.completeDecision({ id: d.id, ...noteFor(d, deps.now()) });
          summary.done.push(d.id);
          break;
        case "rerun": {
          const res = await span("carryout.rerun", { "artemis.decision_id": d.id, "artemis.skill": plan.skill }, () => deps.rerunSkill(plan.skill, plan.inputs, d));
          await quiver.completeDecision({ id: d.id, ...(res.resultUrl ? { resultUrl: res.resultUrl } : {}), ...noteFor(d, deps.now()) });
          summary.done.push(d.id);
          break;
        }
        case "outbound": {
          const connector = plan.action.connector;
          const stop = stopped.get(connector);
          if (stop) {
            summary.deferred.push({ id: d.id, connector, reason: stop });
            continue;
          }
          if (!outbound.configured(connector)) {
            await fail(d, `connector ${connector} is not configured in artemis.config.ts`);
            break;
          }
          const limit = LIMITS[connector];
          if ((await used(connector)) >= limit.max) {
            const reason = `${connector} ceiling of ${limit.max} ${limit.unit}s per ${limit.windowMinutes} min reached`;
            stopped.set(connector, reason);
            summary.deferred.push({ id: d.id, connector, reason });
            log?.event("carryout.deferred", { decision_id: d.id, connector, reason });
            continue;
          }
          let result;
          try {
            result = await span("carryout.action", { "artemis.decision_id": d.id, "artemis.connector": connector }, () =>
              withBackoff(() => outbound.execute(plan.action, { decisionId: d.id }), {
                sleep: deps.sleep,
                onWait: (ms, attempt) => log?.event("carryout.backoff", { decision_id: d.id, connector, wait_ms: ms, attempt }, "warn"),
              }),
            );
          } catch (err) {
            if (err instanceof RateLimitStop) {
              const reason = err.message;
              stopped.set(connector, reason);
              summary.deferred.push({ id: d.id, connector, reason });
              log?.event("carryout.deferred", { decision_id: d.id, connector, reason }, "warn");
              continue;
            }
            throw err;
          }
          usage.set(connector, (usage.get(connector) ?? 0) + 1);
          log?.event("carryout.done", { decision_id: d.id, connector, result_id: result.id });
          await quiver.completeDecision({ id: d.id, resultUrl: result.url, ...noteFor(d, deps.now()) });
          summary.done.push(d.id);
          break;
        }
      }
    } catch (err) {
      if (err instanceof QuiverUnreachableError || (err instanceof AuthError && err.service === "quiver")) throw err;
      if (err instanceof AuthError && plan.kind === "outbound") {
        // A broken connector key stops that connector for the cycle; one decision names it.
        stopped.set(plan.action.connector, `auth ${err.service}`);
      }
      await fail(d, err instanceof AuthError ? `auth ${err.service}` : errorMessage(err)).catch((e: unknown) =>
        log?.event("carryout.fail_record_failed", { decision_id: d.id, error: errorMessage(e) }, "error"),
      );
    }
  }
  log?.event("carryout.end", { done: summary.done.length, declined: summary.declined.length, failed: summary.failed.length, deferred: summary.deferred.length });
  return summary;
}

function noteFor(d: Decision, now: Date): { note?: string } {
  const note = waitNote(d, now);
  return note ? { note } : {};
}
