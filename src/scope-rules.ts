// Scope rules shared by job loading and the tool registry.
// Repo text is untrusted and private. A run that can read repos must not also hold a tool that
// sends model-chosen text to a third party, or an injected file could ask the model to send it out.
// Audit of src/runner/tools.ts: Quiver tools go to the client's own workspace, read_skill_resource
// reads known skill files, the GitHub tools only read allowed repos, fetch_page is limited to the
// client's own sites in a repo run (page-policy.ts), and treg_call sends a model-chosen path,
// query and body to paid providers. So the scopes that grant treg_call are the ones refused.

/** Scopes that route through Treg (analytics, search console, social and paid data). */
export const TREG_SCOPES: readonly string[] = ["treg.read", "analytics.read", "searchConsole.read", "social.read", "listening.read", "enrichment.read"];

/** Scopes that send model-chosen text to a third party, so they can't ride with repo.read. */
export const THIRD_PARTY_SCOPES: readonly string[] = TREG_SCOPES;

/** The scopes in tools that can't be combined with repo.read (empty when the job doesn't read repos). */
export function repoReadConflicts(tools: readonly string[]): string[] {
  if (!tools.includes("repo.read")) return [];
  return tools.filter((t) => THIRD_PARTY_SCOPES.includes(t));
}
