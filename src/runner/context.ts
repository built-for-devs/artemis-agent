// Step 2: load only what the skill declares: the context fields named in artemis-reads,
// the lists in artemis-pulls, the audience entry, and the rubric.
import type { QuiverClient } from "../quiver/client.ts";
import { PULL_TOOLS } from "../quiver/tools.ts";
import { rubricFromQuiver, type Rubric } from "../scoring/rubric.ts";
import type { Skill } from "../skills/loader.ts";

/** Short names in artemis-reads → Quiver context fields (conventions skill, section 1). */
export const READ_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  positioning: ["positioningStatement", "productCategory", "coreProblem", "businessModel"],
  audience: [],
  messaging: ["messagingPillars", "keyDifferentiators"],
  competitors: ["competitiveLandscape", "whyAlternativesFallShort"],
  voice: ["brandVoice", "wordsToUse", "wordsToAvoid", "customerLanguage"],
  proof: ["proofPoints"],
  hypotheses: ["activeHypotheses"],
  objections: ["objections"],
  switchingDynamics: ["switchingDynamics"],
  learnings: ["learnings"],
  aiVisibility: ["aiVisibility"],
});

export interface RunContext {
  fields: Record<string, unknown>;
  audience: { slug: string; entry: unknown; note?: string } | null;
  pulls: Record<string, unknown>;
  missing: string[];
  rubric: Rubric | null;
}

/** Quiver Hosted stores audiences as a list of { slug, name, ... }; older contexts use a map keyed by slug. */
function audienceMap(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const entries = raw
    .filter((a): a is Record<string, unknown> => typeof a === "object" && a !== null && typeof (a as Record<string, unknown>)["slug"] === "string")
    .map((a) => [String(a["slug"]), a] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function pickAudience(context: Record<string, unknown>, requested: string | undefined): RunContext["audience"] {
  const map = audienceMap(context["audiences"]);
  if (map && typeof map === "object" && !Array.isArray(map)) {
    const entries = Object.entries(map as Record<string, unknown>);
    if (requested) {
      const hit = entries.find(([slug]) => slug === requested);
      if (hit) return { slug: hit[0], entry: hit[1] };
      return null;
    }
    if (entries.length === 1) return { slug: entries[0]![0], entry: entries[0]![1] };
    return null;
  }
  if (context["icpDefinition"] !== undefined) {
    return { slug: requested ?? "icp", entry: context["icpDefinition"], note: "context has no audiences map; icpDefinition used as the single audience" };
  }
  return null;
}

export async function loadRunContext(quiver: QuiverClient, skill: Skill, audienceSlug: string | undefined): Promise<RunContext> {
  const context = await quiver.getContext();
  const fields: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const read of skill.contract.reads) {
    for (const field of READ_FIELDS[read] ?? [read]) {
      if (context[field] !== undefined) fields[field] = context[field];
      else missing.push(field);
    }
  }
  const audience = pickAudience(context, audienceSlug);
  if (!audience && (audienceSlug || skill.contract.inputs.some((i) => i.startsWith("audience")))) {
    missing.push(audienceSlug ? `audiences.${audienceSlug}` : "audience (several audiences and none named)");
  }
  const pulls: Record<string, unknown> = {};
  for (const pull of skill.contract.pulls) {
    const spec = PULL_TOOLS[pull];
    if (!spec) {
      missing.push(`pull:${pull}`);
      continue;
    }
    try {
      pulls[pull] = await quiver.call(spec.tool, spec.args ?? {});
    } catch (err) {
      if ((err as Error).name === "AuthError" || (err as Error).name === "QuiverUnreachableError") throw err;
      missing.push(`pull:${pull} (${(err as Error).message})`);
    }
  }
  let rubric: Rubric | null = null;
  if (skill.contract.outputType) {
    rubric = rubricFromQuiver(await quiver.getRubric(skill.contract.outputType, audience?.slug));
  }
  return { fields, audience, pulls, missing, rubric };
}
