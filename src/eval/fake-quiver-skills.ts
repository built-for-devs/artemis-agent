// The fake Quiver's skill tools: list_skills and get_skill per the contract, served from a
// local catalog checkout, plus the resources a split payload points at. get_skill opens a
// run: host "runner" takes the lock and the once-a-day refusal; "claude-app" and "scheduled"
// runs are recorded and never locked or refused. Quiver's real skill tools read tool names
// from the skill's metadata; the catalog does not declare them yet, so the fake reads the
// names of its own tools that each SKILL.md cites.
import { z } from "zod";
import { Catalog, type WorkspaceView } from "../skills/catalog.ts";
import { SKILL_HOSTS } from "../skills/contract.ts";
import { fail, type Row, type ToolSpec } from "./fake-quiver-types.ts";

export interface SkillToolDeps {
  catalog: Catalog | null;
  workspace: () => WorkspaceView;
  toolNames: () => string[];
  /** Opens a runner run under the skill's name; returns { run_id } or { refused, reason }. */
  startRunnerRun: (job: string) => Row;
  /** Records a run that is never locked or refused (claude-app, scheduled). */
  recordRun: (job: string, host: string) => string;
}

function need(catalog: Catalog | null): Catalog {
  return catalog ?? fail("No Artemis catalog is vendored on this server.");
}

export function skillTools(deps: SkillToolDeps): Record<string, ToolSpec> {
  return {
    list_skills: {
      description:
        "List the Artemis catalog: each skill's name, one-line description, output type, the adapter categories it uses, and which of those the workspace has not configured. kind: skill (default), adapter or all. filter narrows by name or description.",
      input: z.object({ kind: z.enum(["skill", "adapter", "all"]).optional(), filter: z.string().max(200).optional() }),
      handler: (a) => need(deps.catalog).list({ ...(a["kind"] ? { kind: a["kind"] } : {}), ...(a["filter"] ? { filter: a["filter"] } : {}) }, deps.workspace()),
    },
    get_skill: {
      description:
        "Load the Artemis method before producing any marketing deliverable: positioning, messaging, content strategy, blog or social drafts, launch plans, sales kits, lifecycle email, SEO or AI-visibility audits, competitor work, weekly reports, research synthesis. Call this first, then follow the method it returns.",
      input: z.object({ name: z.string().trim().min(1).max(64), audience: z.string().trim().max(64).optional(), host: z.enum(SKILL_HOSTS).optional() }),
      handler: async (a) => {
        const catalog = need(deps.catalog);
        const name = String(a["name"]);
        const isSkill = catalog.names("skill").includes(name);
        let runId: string | null = null;
        if (isSkill) {
          const host = String(a["host"] ?? "claude-app");
          if (host === "runner") {
            const started = deps.startRunnerRun(name);
            if (started["refused"]) fail(`refused: ${String(started["reason"])}`);
            runId = String(started["run_id"]);
          } else {
            runId = deps.recordRun(name, host);
          }
        }
        return catalog.get(name, { runId, knownTools: deps.toolNames(), ...(a["audience"] ? { audience: String(a["audience"]) } : {}) }, deps.workspace());
      },
    },
  };
}
