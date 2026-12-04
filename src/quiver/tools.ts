// Quiver MCP tool names the agent knows, which ones it may never call, and how a job's
// declared tool scopes map onto the tools the model sees.

/**
 * The agent never changes context itself: these never reach the model or the client.
 * propose_context_update is not here: it only creates a proposal a person accepts or rejects
 * in Quiver, and the model gets it only through the quiver.propose scope.
 */
export const FORBIDDEN_TOOLS: readonly string[] = Object.freeze(["apply_context_update", "action_proposal", "restore_context_version"]);

/** Exists on the server for members; the agent never answers a decision. */
export const NEVER_CALLED: readonly string[] = Object.freeze(["answer_decision"]);

/** Called by code only (run state, decisions, dedupe, spend); never offered to the model. */
export const CODE_ONLY_TOOLS: readonly string[] = Object.freeze([
  "create_decision",
  "complete_decision",
  "list_decisions",
  "get_decision",
  "comment_decision",
  "run_started",
  "run_finished",
  "pause_job",
  "resume_job",
  "list_jobs",
  "list_runs",
  "last_seen",
  "mark_seen",
  "spend",
  "run_competitor_scan",
  "list_skills",
  "get_skill",
]);

/** Tools available on Quiver Hosted that the agent reads or writes. */
export const READ_TOOLS: readonly string[] = Object.freeze([
  "get_context",
  "get_context_history",
  "list_proposals",
  "get_dashboard_summary",
  "get_this_week",
  "list_tasks",
  "list_artifacts",
  "get_artifact",
  "list_content",
  "get_content",
  "get_content_metrics",
  "get_content_calendar",
  "list_campaigns",
  "get_campaign",
  "list_research_entries",
  "get_research_entry",
  "list_quotes",
  "list_competitors",
  "get_competitor",
  "get_competitive_intel",
  "get_performance_log",
  "get_close_the_loop_queue",
  "get_linear_payload",
  "list_sessions",
  "get_session",
  "get_rubric",
  "recall",
  "list_memories",
  "get_metrics",
  "get_visibility_history",
  "get_aeo_history",
  "get_integrations",
]);

/** Job tool scopes → Quiver tools the model may call. */
export const QUIVER_SCOPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "quiver.read": READ_TOOLS,
  "quiver.saveArtifact": ["save_artifact", "update_artifact", "update_artifact_status"],
  "quiver.saveContent": ["save_content", "update_content", "add_distribution"],
  "quiver.logPerformance": ["log_performance", "log_content_metrics"],
  "quiver.research": ["save_research_entry", "update_research_entry"],
  "quiver.tasks": ["create_task", "update_task", "submit_task_for_review"],
  "quiver.campaigns": ["create_campaign", "update_campaign"],
  "quiver.metrics": ["record_metrics"],
  "quiver.visibility": ["record_visibility_run", "record_aeo_audit"],
  "quiver.memory": ["remember"],
  "quiver.propose": ["propose_context_update"],
});

/** The skill tools the runner loads skills with (unless ARTEMIS_SKILLS_DIR names a local catalog). */
export const SKILL_TOOLS: readonly string[] = Object.freeze(["list_skills", "get_skill"]);

/** Tools the runner itself calls on every run, whatever the job: run state, decisions, spend, context. */
export const RUNNER_TOOLS: readonly string[] = Object.freeze([
  "get_context",
  "run_started",
  "run_finished",
  "create_decision",
  "list_decisions",
  "complete_decision",
  "pause_job",
  "resume_job",
  // Carry-out reads paused jobs before it handles any decision.
  "list_jobs",
  // Dedupe: job pre() steps (listening, the change-pipeline poll) and the deploy hook.
  "last_seen",
  "mark_seen",
  "spend",
]);

/**
 * Tools Quiver shows only to a person's key. An Agent MCP key never lists them, so a key that
 * does is a personal key: the runner would act as that person and could answer its own decisions.
 * propose_context_update is not one of them: Agent MCP keys may propose context changes.
 */
export const PERSONAL_KEY_TOOLS: readonly string[] = Object.freeze(["apply_context_update", "answer_decision", "action_proposal"]);

/** The tools each scope needs to do its job: the write tools of a write scope; none for quiver.read. */
export function scopeWriteTools(scope: string): readonly string[] {
  return scope === "quiver.read" ? [] : (QUIVER_SCOPES[scope] ?? []);
}

export function isForbidden(name: string): boolean {
  return FORBIDDEN_TOOLS.includes(name) || NEVER_CALLED.includes(name);
}

/** Tool names the model may call for a set of job scopes. Forbidden and code-only tools never appear. */
export function quiverToolsForScopes(scopes: readonly string[]): string[] {
  const names = new Set<string>();
  for (const scope of scopes) for (const t of QUIVER_SCOPES[scope] ?? []) names.add(t);
  return [...names].filter((n) => !isForbidden(n) && !CODE_ONLY_TOOLS.includes(n)).sort();
}

/** Skill `artemis-pulls` names → the Quiver list tool and arguments that fetch them. */
export const PULL_TOOLS: Readonly<Record<string, { tool: string; args?: Record<string, unknown> }>> = Object.freeze({
  research: { tool: "list_research_entries" },
  competitors: { tool: "list_competitors" },
  calendar: { tool: "get_content_calendar" },
  content: { tool: "list_content" },
  quotes: { tool: "list_quotes" },
  campaigns: { tool: "list_campaigns" },
  tasks: { tool: "list_tasks" },
  performance: { tool: "get_performance_log" },
  metrics: { tool: "get_metrics" },
  artifacts: { tool: "list_artifacts" },
  proposals: { tool: "list_proposals" },
  "this-week": { tool: "get_this_week" },
  decisions: { tool: "list_decisions", args: { status: "pending" } },
  visibility: { tool: "get_visibility_history", args: { runs: 4 } },
  memories: { tool: "list_memories", args: { scope: "workspace" } },
});
