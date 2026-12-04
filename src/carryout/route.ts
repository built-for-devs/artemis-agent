// Answered decision → what carry-out does with it. Pure; every outcome is listed.
import { BugReportSchema, REPORT_BUG_SKILL, type BugReport } from "../bugs/contract.ts";
import type { OutboundAction } from "../connectors/index.ts";
import { verifyPayload } from "../runner/outbound.ts";
import { optionKey, type Decision } from "../quiver/client.ts";
import { PAUSE_OPTION, RETRY_OPTION, RUN_FAILURE_SKILL } from "../runner/failure.ts";

export type CarryPlan =
  | { kind: "outbound"; action: OutboundAction }
  | { kind: "complete_no" }
  | { kind: "resume_job"; job: string }
  | { kind: "rerun"; skill: string; inputs: Record<string, unknown> }
  | { kind: "report_bug"; report: BugReport }
  /** A failed run's "Retry now": run the job again, forced, in this cycle. */
  | { kind: "retry_job"; job: string; inputs?: Record<string, unknown>; audience?: string; replayable: boolean }
  /** A failed run's "Pause this job". */
  | { kind: "pause_job"; job: string; step: string }
  | { kind: "invalid"; reason: string };

export const RESUME_SKILL = "artemis:resume-job";

/** A notice the agent raised; any answer closes it with nothing to carry out. */
export const ACK_SKILL = "artemis:acknowledge";

export function isYes(answer: Decision["answer"]): boolean {
  const choice = answer?.choice;
  if (choice === true) return true;
  if (typeof choice === "string") return /^(yes|y|approve|approved|ok)$/i.test(choice.trim());
  return false;
}

function stripPrefix(skill: string): string {
  return skill.replace(/^artemis:/, "");
}

/** Quiver answers a pick_one with { choice: "pick", text: <option key> }; map the key back to its label. */
export function chosenOption(d: Decision): string | null {
  const a = d.answer;
  if (!a) return null;
  const key = a.choice === "pick" ? a.text : typeof a.choice === "string" ? a.choice : a.text;
  if (!key) return null;
  const opts = (d.options ?? []) as { key?: string; label?: string }[];
  const hit = opts.find((o) => o && typeof o === "object" && o.key === key);
  return hit?.label ?? key;
}

export function planFor(d: Decision): CarryPlan {
  const action = d.action ?? null;
  const params = action?.params ?? {};
  const originating = stripPrefix(action?.skill ?? d.skill ?? d.created_by ?? "");
  const base = { decision_id: d.id, artifact_id: params["artifact_id"] ?? null };

  if (action?.skill === ACK_SKILL) return { kind: "complete_no" };
  if (action?.skill === REPORT_BUG_SKILL) {
    // Only the report the person saw is sent, and only on a yes.
    if (!isYes(d.answer)) return { kind: "complete_no" };
    const parsed = BugReportSchema.safeParse(params["report"]);
    return parsed.success ? { kind: "report_bug", report: parsed.data } : { kind: "invalid", reason: "report-bug action without a valid report" };
  }
  if (action?.skill === RUN_FAILURE_SKILL) return planRunFailure(d, params);
  if (action?.skill === RESUME_SKILL) {
    if (d.type === "yes_no" && !isYes(d.answer)) return { kind: "complete_no" };
    const job = params["job"];
    return typeof job === "string" ? { kind: "resume_job", job } : { kind: "invalid", reason: "resume-job action without a job" };
  }

  switch (d.type) {
    case "yes_no": {
      if (!isYes(d.answer)) return { kind: "complete_no" };
      if (params["connector"] !== undefined) {
        // Only the payload the approver saw runs: the hash must be present and match.
        const verified = verifyPayload(params);
        return verified.ok ? { kind: "outbound", action: verified.action } : { kind: "invalid", reason: verified.reason };
      }
      if (!originating) return { kind: "invalid", reason: "no skill named in the action" };
      return { kind: "rerun", skill: originating, inputs: { ...params, ...base, approved: true } };
    }
    case "pick_one": {
      if (!originating) return { kind: "invalid", reason: "no originating skill" };
      return { kind: "rerun", skill: originating, inputs: { ...params, ...base, chosen: chosenOption(d) } };
    }
    case "answer": {
      if (!originating) return { kind: "invalid", reason: "no originating skill" };
      return { kind: "rerun", skill: originating, inputs: { ...params, ...base, answer: d.answer?.text ?? d.answer?.choice ?? "" } };
    }
    case "yes_with_changes": {
      if (!originating) return { kind: "invalid", reason: "no originating skill" };
      return { kind: "rerun", skill: originating, inputs: { ...params, ...base, changes: d.answer?.note ?? d.answer?.text ?? "" } };
    }
  }
}

/** Retry now / Pause this job / Dismiss on a run-failure decision. Anything else (a comment) closes it. */
function planRunFailure(d: Decision, params: Record<string, unknown>): CarryPlan {
  const job = params["job"];
  if (typeof job !== "string" || !job) return { kind: "invalid", reason: "run-failure action without a job" };
  const chosen = optionKey(chosenOption(d) ?? "");
  if (chosen === optionKey(RETRY_OPTION) || chosen === "retry") {
    const inputs = params["inputs"];
    const audience = params["audience"];
    return {
      kind: "retry_job",
      job,
      ...(inputs && typeof inputs === "object" && !Array.isArray(inputs) ? { inputs: inputs as Record<string, unknown> } : {}),
      ...(typeof audience === "string" && audience ? { audience } : {}),
      replayable: params["replay"] !== "unavailable",
    };
  }
  if (chosen === optionKey(PAUSE_OPTION) || chosen === "pause") return { kind: "pause_job", job, step: typeof params["step"] === "string" ? params["step"] : "" };
  return { kind: "complete_no" };
}
