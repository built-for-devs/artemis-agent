// Steps 2 to 5 for one skill run: load context, build the prompt, run the agent loop,
// score, review, and create decisions. Run state (steps 1 and 6) lives in runner/index.ts.
import type { ArtemisConfig } from "../config.ts";
import { HostDeadlineError } from "../errors.ts";
import type { FetchLike } from "../connectors/http.ts";
import type { Gateway } from "../gateway/index.ts";
import type { NewDecision, QuiverClient } from "../quiver/client.ts";
import { reviewOutput, type ReviewResult } from "../review/index.ts";
import { route, scoreOutput, type Route, type ScoreResult } from "../scoring/index.ts";
import type { Skill, SkillSource } from "../skills/loader.ts";
import type { Telemetry } from "../telemetry/index.ts";
import { loadRunContext, type RunContext } from "./context.ts";
import { notedLine, type NotedLine } from "./finding.ts";
import { RunDeadline } from "./deadline.ts";
import { agentLoop } from "./loop.ts";
import { buildPrompt } from "./prompt.ts";
import { RunLedger } from "./produced.ts";
import { knownEmailsFrom, sealOutboundDecisions } from "./outbound.ts";
import { buildRegistry, type FinishPayload } from "./tools.ts";

export class StepError extends Error {
  readonly step: string;
  readonly original: unknown;
  constructor(step: string, original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "StepError";
    this.step = step;
    this.original = original;
  }
}

/** Runs fn and tags any failure with the step it happened in. */
export async function step<T>(name: string, tel: Telemetry, attrs: Record<string, string | number | boolean>, fn: () => Promise<T>): Promise<T> {
  try {
    return await tel.span(`step ${name}`, attrs, fn);
  } catch (err) {
    throw err instanceof StepError ? err : new StepError(name, err);
  }
}

export interface SkillRunInput {
  /** The skill as get_skill returned it (the caller opened, or fell back to, the run). */
  skill: Skill;
  jobName: string;
  runId: string;
  scopes: readonly string[];
  audience: string | undefined;
  facts: Record<string, unknown>;
  inputs: Record<string, unknown>;
  timeoutSec: number;
  /** The run's one deadline, counted from when the invocation started. Omitted: timeoutSec from now. */
  deadline?: RunDeadline;
}

export interface SkillRunDeps {
  config: ArtemisConfig;
  quiver: QuiverClient;
  gateway: Gateway;
  telemetry: Telemetry;
  /** Where the model's read_skill_resource fetches references from. */
  skills?: SkillSource;
  fetch?: FetchLike;
  now: () => Date;
  /** Records what the run saves as it saves it; the caller reads it when the run fails. */
  ledger?: RunLedger;
}

export interface SkillRunResult {
  skill: Skill;
  context: RunContext;
  finish: FinishPayload;
  score: ScoreResult | null;
  routed: Route | null;
  review: ReviewResult | null;
  decisionIds: string[];
  produced: ReturnType<RunLedger["list"]>;
  noted: NotedLine[];
  rubricMissing: boolean;
}

export async function runSkill(input: SkillRunInput, deps: SkillRunDeps): Promise<SkillRunResult> {
  const { telemetry: tel, quiver, gateway, config } = deps;
  const skill = input.skill;
  const ledger = deps.ledger ?? new RunLedger();
  const context = await step("context", tel, { "artemis.skill": skill.name, "artemis.catalog_version": skill.catalogVersion }, async () => {
    const context = await loadRunContext(quiver, skill, input.audience);
    tel.log.event("context.loaded", { fields: Object.keys(context.fields), pulls: Object.keys(context.pulls), missing: context.missing, rubric: Boolean(context.rubric), rubric_source: skill.rubric?.source ?? null });
    return context;
  });
  noteMissingAudience(input.audience, context, ledger, tel);

  const empty = (extra: Partial<SkillRunResult>): SkillRunResult => ({
    skill,
    context,
    finish: { output: "", nothing_new: false, headline: "", line: "", noted: [], produced: [], decisions: [] },
    score: null,
    routed: null,
    review: null,
    decisionIds: [],
    produced: [],
    noted: [],
    rubricMissing: false,
    ...extra,
  });

  // Conventions section 5: a skill with an output type and no rubric (neither the workspace's
  // nor a shipped one came back from get_skill) becomes an answer decision and the run stops.
  if (skill.contract.outputType && !context.rubric) {
    const id = await step("decisions", tel, {}, () =>
      quiver.createDecision({
        type: "answer",
        question: `Write the rubric for ${skill.contract.outputType} so ${skill.name} can run? Neither the workspace nor the catalog has one; save it in Quiver as a rubric artifact.`,
        reason: "No rubric for this output type; the agent never scores against a rubric it wrote.",
        idempotency_key: `${input.runId}:rubric:${skill.contract.outputType}`,
        created_by: `artemis:${skill.name}`,
        action: { skill: skill.name, params: { audience: input.audience ?? null } },
      }),
    );
    ledger.addDecision(id);
    return empty({
      rubricMissing: true,
      decisionIds: [id],
      produced: ledger.list(),
      noted: ledger.notes(),
      finish: { output: "", nothing_new: false, headline: "0 outputs", line: `No rubric for ${skill.contract.outputType}; asked for one.`, noted: [], produced: [], decisions: [] },
    });
  }

  const existingArtifactId = await findTodaysArtifact(quiver, skill.name, input.audience, deps.now());
  const clock = (): number => deps.now().getTime();
  const deadline = input.deadline ?? new RunDeadline({ startedAt: clock(), timeoutSec: input.timeoutSec, now: clock });
  const registry = await step("prompt", tel, {}, () =>
    buildRegistry({
      scopes: input.scopes,
      quiver,
      skill,
      config,
      log: tel.log,
      spend: gateway,
      produced: ledger,
      ...(deps.skills ? { skills: deps.skills } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }),
  );
  // Network tools get the time left, never more than http.timeoutMs, where the host stops the function.
  if (deadline.hostLimited) registry.callLimit = () => Math.min(config.http.timeoutMs, deadline.remainingMs());
  // How long the first draft and its score took: what a redraft or a review is expected to need.
  let draftMs = 0;
  let scoreMs = 0;
  const timed = async <T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> => {
    const from = clock();
    const value = await fn();
    return { value, ms: clock() - from };
  };
  const draft = async (feedback?: string): Promise<FinishPayload> => {
    registry.finished = undefined;
    const prompt = buildPrompt({
      skill,
      rubric: context.rubric,
      context,
      facts: input.facts,
      inputs: input.inputs,
      ...(existingArtifactId ? { existingArtifactId } : {}),
      ...(feedback ? { feedback } : {}),
      ...(registry.notes.length > 0 ? { toolNotes: registry.notes } : {}),
    });
    const res = await step("agent", tel, { "artemis.tools": registry.names().length }, () =>
      agentLoop({
        gateway,
        registry,
        system: prompt.system,
        user: prompt.user,
        deadline: deadline.at,
        now: clock,
        ...(deadline.hostLimited ? { onTimeout: () => deadline.stopError("agent") } : {}),
      }),
    );
    tel.log.event("agent.finished", { turns: res.turns, tools: res.toolCalls, decisions: res.finish.decisions.length, nothing_new: res.finish.nothing_new });
    return res.finish;
  };

  const first = await timed(() => draft());
  let finish = first.value;
  draftMs = first.ms;
  if (finish.nothing_new) return empty({ finish, produced: ledger.list(), noted: ledger.notes() });

  let score: ScoreResult | null = null;
  let routed: Route | null = null;
  const thresholds = { high: context.rubric?.high ?? config.scoring.high, low: context.rubric?.low ?? config.scoring.low };
  if (context.rubric && finish.output.trim()) {
    const rubric = context.rubric;
    const firstOutput = finish.output;
    const scored = await timed(() => step("score", tel, {}, () => scoreOutput({ gateway, rubric, output: firstOutput, audience: context.audience?.entry })));
    score = scored.value;
    scoreMs = scored.ms;
    routed = route(score, thresholds, { isPublic: skill.contract.public, redrafted: false });
    if (routed === "redraft") {
      const weakest = [...score.dimensions].sort((a, b) => a.score - b.score).slice(0, 2);
      const feedback = `The draft scored ${score.score}/10 (low line ${thresholds.low}). Biggest reason: ${score.biggestReason}. Redraft once against the lowest dimensions: ${weakest.map((d) => `${d.name} (${d.score}/5: ${d.reason})`).join("; ")}.\n\nPrevious draft:\n${finish.output}`;
      // A redraft takes about as long as the first draft and its score did. Where the host stops
      // the function, one that cannot fit is skipped, and the best draft so far goes on.
      if (deadline.hostLimited && !deadline.hasRoomFor(draftMs + scoreMs)) {
        ledger.note(`Skipped the redraft: too little time left before ${deadline.limitPhrase()}. This is the first draft; check it before you use it.`);
      } else {
        // The redraft and its score stand or fall together: with no time for either, the first
        // draft and its score are what the decision shows, and its artifact is put back as it was.
        const restore = deadline.hostLimited ? await snapshotArtifact(quiver, finish.artifact_id ?? existingArtifactId, tel) : undefined;
        try {
          const redraft = await draft(feedback);
          const rescored = await step("score", tel, { "artemis.redraft": true }, () => scoreOutput({ gateway, rubric, output: redraft.output, audience: context.audience?.entry }));
          finish = redraft;
          score = rescored;
        } catch (err) {
          if (!ranOutOfTime(err)) throw err;
          await restore?.();
          ledger.note(`The redraft ran out of time before ${deadline.limitPhrase()} and was dropped. The first draft is what the decision shows; check the saved draft in Quiver.`);
        }
      }
      routed = route(score, thresholds, { isPublic: skill.contract.public, redrafted: true });
    }
    tel.log.event("score", { score: score.score, total: score.total, max: score.max, auto_low: score.autoLow, route: routed });
    await logScoreOnArtifact(quiver, finish.artifact_id, score, (skill.contract.outputType ?? "none").split(",")[0]!.trim(), tel, ledger);
  } else if (skill.contract.public && finish.output.trim()) {
    routed = "decision";
  }

  const wantsDecision = routed === "decision" || finish.decisions.length > 0;
  let review: ReviewResult | null = null;
  if (wantsDecision && context.rubric && finish.output.trim()) {
    const rubric = context.rubric;
    const skipped = (): void => ledger.note(`Skipped the review: too little time left before ${deadline.limitPhrase()}. The decision has no second opinion.`);
    // A review takes about as long as the score did.
    if (deadline.hostLimited && !deadline.hasRoomFor(scoreMs)) {
      skipped();
    } else {
      review = await step("review", tel, {}, () => reviewOutput({ gateway, config, rubric, output: finish.output })).catch((err: unknown) => {
        tel.log.event("review.failed", { error: err instanceof Error ? err.message : String(err) }, "warn");
        if (ranOutOfTime(err)) skipped();
        return null;
      });
    }
  }

  // What the model reported in finish joins what the ledger saw it save (same id: one entry).
  if (finish.artifact_id || finish.artifact_url) ledger.add({ kind: "artifact", ...(finish.artifact_id ? { id: finish.artifact_id } : {}), ...(finish.artifact_url ? { url: finish.artifact_url } : {}) });
  for (const p of finish.produced) {
    if (p.kind !== "artifact" && p.kind !== "decision") ledger.add({ kind: p.kind, ...(p.id ? { id: p.id } : {}), ...(p.url ? { url: p.url } : {}) });
  }

  const planned = await sealOutboundDecisions(planDecisions({ skill, finish, routed, score, review, runId: input.runId }), {
    config,
    scopes: input.scopes,
    skillName: skill.name,
    knownEmails: knownEmailsFrom({ context: () => quiver.getContext(), integrations: () => quiver.call("get_integrations") }),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const decisionIds: string[] = [];
  for (const d of planned) {
    const id = await step("decisions", tel, { "artemis.decision_type": d.type }, () => quiver.createDecision(d));
    tel.log.event("decision.created", { id, type: d.type, idempotency_key: d.idempotency_key });
    ledger.addDecision(id);
    decisionIds.push(id);
  }

  const noted: NotedLine[] = [];
  for (const n of finish.noted) {
    if (!n.slug) {
      noted.push({ metric: n.metric, value: n.value, delta: null, range: "not established" });
      continue;
    }
    const history = await quiver
      .getMetrics({ metric: n.slug, ...(n.source ? { source: n.source } : {}) })
      .catch(() => []);
    // History may already include today's snapshot written by this run; compare against earlier points.
    const today = deps.now().toISOString().slice(0, 10);
    noted.push(notedLine(n, history.filter((p) => !p.captured_at.startsWith(today))));
  }

  return { skill, context, finish, score, routed, review, decisionIds, produced: ledger.list(), noted: [...noted, ...ledger.notes()], rubricMissing: false };
}

/** A step failed because the run's deadline came (not because something broke). */
function ranOutOfTime(err: unknown): boolean {
  return (err instanceof StepError ? err.original : err) instanceof HostDeadlineError;
}

/**
 * A job named an audience the workspace doesn't have: the run goes on (with the ICP when the
 * context has one), and says so in its finding and its log.
 */
export function noteMissingAudience(requested: string | undefined, context: RunContext, ledger: RunLedger, tel: Telemetry): void {
  if (!requested) return;
  const found = context.audience && !context.audience.note && context.audience.slug === requested;
  if (found) return;
  const fallback = context.audience ? "icp" : "none";
  const instead = fallback === "icp" ? "wrote for the ICP instead" : "wrote without an audience";
  ledger.note(`Audience '${requested}' isn't in this workspace; ${instead}. Add the audience in Quiver → Context or change the job's audience.`);
  tel.log.event("audience.missing", { audience: requested, fallback }, "warn");
}

/** Decisions the run raises: the model's, plus one when routing or publicity requires it and the model raised none. */
export function planDecisions(p: {
  skill: Skill;
  finish: FinishPayload;
  routed: Route | null;
  score: ScoreResult | null;
  review: ReviewResult | null;
  runId: string;
}): NewDecision[] {
  const artifactKey = p.finish.artifact_id ?? "none";
  const reviewText = p.review && p.review.findings.length > 0 ? `\n\nReview (${p.review.provider} ${p.review.model}):\n${p.review.findings.map((f, i) => `${i + 1}. ${f}`).join("\n")}` : "";
  const scoreValue = p.score?.score;
  const base = (i: number) => ({
    idempotency_key: `${p.runId}:${artifactKey}:${i}`,
    created_by: `artemis:${p.skill.name}`,
    ...(scoreValue !== undefined ? { score: scoreValue } : {}),
  });
  const list: NewDecision[] = p.finish.decisions.map((d, i) => ({
    ...base(i),
    type: d.type,
    question: d.question,
    summary: `${d.summary ?? ""}${reviewText}`.trim(),
    ...(d.recommend ? { recommend: d.recommend } : {}),
    reason: d.reason ?? p.score?.biggestReason ?? "",
    ...(d.options ? { options: d.options } : {}),
    ...(d.evidence_url ? { evidence_url: d.evidence_url } : {}),
    ...((d.artifact_id ?? p.finish.artifact_id) ? { artifact_id: (d.artifact_id ?? p.finish.artifact_id)! } : {}),
    action: d.action ?? { skill: p.skill.name, params: { artifact_id: p.finish.artifact_id ?? null } },
  }));
  if (list.length === 0 && p.routed === "decision") {
    const low = p.score ? p.score.autoLow || p.score.score < 5 : false;
    list.push({
      ...base(0),
      type: "yes_no",
      question: `Accept the ${p.skill.contract.outputType ?? p.skill.name} from ${p.skill.name} as drafted?`,
      summary: `${p.finish.line}${reviewText}`.trim(),
      recommend: low ? "no" : "yes",
      reason: p.score?.biggestReason ?? "public result; a person approves before anything leaves the workspace",
      ...(p.finish.artifact_id ? { artifact_id: p.finish.artifact_id } : {}),
      action: { skill: p.skill.name, params: { artifact_id: p.finish.artifact_id ?? null } },
    });
  }
  return list;
}

/**
 * The artifact's content before a redraft, and a function that puts it back. A same-day rerun
 * has both drafts edit one artifact; if the redraft is dropped, the artifact must still match
 * the first draft's score. Best effort: a failure here is logged and the run goes on.
 */
async function snapshotArtifact(quiver: QuiverClient, artifactId: string | undefined, tel: Telemetry): Promise<(() => Promise<void>) | undefined> {
  if (!artifactId) return undefined;
  try {
    const raw = (await quiver.call("get_artifact", { artifact_id: artifactId })) as Record<string, unknown> | null;
    const row = (raw && typeof raw["artifact"] === "object" ? (raw["artifact"] as Record<string, unknown>) : raw) ?? {};
    const content = row["content"];
    if (typeof content !== "string") return undefined;
    return async () => {
      try {
        await quiver.call("update_artifact", { artifact_id: artifactId, content });
      } catch (err) {
        tel.log.event("artifact.restore_failed", { artifact_id: artifactId, error: err instanceof Error ? err.message : String(err) }, "warn");
      }
    };
  } catch (err) {
    tel.log.event("artifact.snapshot_failed", { artifact_id: artifactId, error: err instanceof Error ? err.message : String(err) }, "warn");
    return undefined;
  }
}

async function findTodaysArtifact(quiver: QuiverClient, skill: string, audience: string | undefined, now: Date): Promise<string | undefined> {
  try {
    const raw = await quiver.call("list_artifacts", { skill_used: `artemis:${skill}` });
    const today = now.toISOString().slice(0, 10);
    const rows = (Array.isArray(raw) ? raw : ((raw as { artifacts?: unknown[] } | null)?.artifacts ?? [])) as Record<string, unknown>[];
    const hit = rows.find((a) => {
      const created = String(a["created_at"] ?? a["createdAt"] ?? "");
      const tags = Array.isArray(a["tags"]) ? (a["tags"] as string[]) : [];
      return created.startsWith(today) && (!audience || tags.includes(audience)) && (a["skill_used"] === undefined || a["skill_used"] === `artemis:${skill}`);
    });
    return hit ? String(hit["id"]) : undefined;
  } catch (err) {
    if (["AuthError", "QuiverUnreachableError"].includes((err as Error).name)) throw err;
    return undefined;
  }
}

// Quiver Hosted's update_artifact takes score: { value, max, rubric_output_type, reason, sure_no_hits[] }.
async function logScoreOnArtifact(quiver: QuiverClient, artifactId: string | undefined, score: ScoreResult, outputType: string, tel: Telemetry, ledger: RunLedger): Promise<void> {
  if (!artifactId) return;
  try {
    const result = await quiver.call("update_artifact", {
      artifact_id: artifactId,
      score: {
        value: score.score,
        max: 10,
        rubric_output_type: outputType,
        reason: score.biggestReason,
        sure_no_hits: score.sureNo.filter((s) => s.hit).map((s) => s.line),
      },
    });
    // Quiver may raise a ship or redraft decision for the scored artifact.
    ledger.recordScoreDecision(result);
  } catch (err) {
    tel.log.event("score.log_failed", { artifact_id: artifactId, error: err instanceof Error ? err.message : String(err) }, "warn");
  }
}
