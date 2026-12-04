// Which unset environment variables are worth naming in a config error. env() records every
// unset name it reads, including optional ones; listing all of them buries the real problem.
// Only names that feed a failing config path are kept.

/** The documented variables (README, Environment variables) and the config path each one feeds. */
export const DOCUMENTED_ENV_PATHS: Readonly<Record<string, string>> = Object.freeze({
  QUIVER_AGENT_KEY: "quiver.key",
  QUIVER_MCP_URL: "quiver.url",
  ANTHROPIC_API_KEY: "models.keys.anthropic",
  OPENAI_API_KEY: "models.keys.openai",
  GEMINI_API_KEY: "models.keys.google",
  OPENROUTER_API_KEY: "models.keys.openrouter",
  ARTEMIS_HOST: "host",
  ARTEMIS_TIMEZONE: "timezone",
  ARTEMIS_WATCH_REPOS: "watch.repos",
  ARTEMIS_PRODUCT_REPOS: "product.repos",
  ARTEMIS_PRODUCT_SITES: "product.sites",
  DEPLOY_HOOK_SECRET: "watch.deployHookSecret",
  GITHUB_TOKEN: "connectors.github",
  LINKEDIN_TOKEN: "connectors.linkedin",
  LINKEDIN_AUTHOR_URN: "connectors.linkedinAuthor",
  X_TOKEN: "connectors.x",
  RESEND_API_KEY: "connectors.email",
  ARTEMIS_EMAIL_FROM: "connectors.emailFrom",
  SWYTCHCODE_MCP_URL: "connectors.governance.url",
  SWYTCHCODE_TOKEN: "connectors.governance.token",
  TREG_TOKEN: "treg.token",
  TREG_ORG: "treg.org",
  ARTEMIS_NOTIFY_WEBHOOK: "notify.webhook",
});

/** Words too common in variable names to link a name to a path. */
const GENERIC_WORDS = new Set(["artemis", "api", "env"]);

type Path = readonly PropertyKey[];

const segments = (path: Path): string[] => path.filter((p): p is string => typeof p === "string");

/** One path is a prefix of the other: `models.keys` and `models.keys.anthropic` overlap. */
function overlaps(a: string[], b: string[]): boolean {
  const n = Math.min(a.length, b.length);
  return a.slice(0, n).every((s, i) => s === b[i]);
}

/** Lowercase words of a path segment or variable name, singular: `deployHookSecret` gives deploy, hook, secret. */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
}

/** Whether an unset variable plausibly feeds a config path that failed validation. */
export function feedsPath(name: string, path: Path): boolean {
  const failing = segments(path);
  if (failing.length === 0) return true;
  const documented = DOCUMENTED_ENV_PATHS[name];
  if (documented !== undefined) return overlaps(documented.split("."), failing);
  const pathWords = new Set(failing.flatMap(words));
  return words(name).some((w) => !GENERIC_WORDS.has(w) && pathWords.has(w));
}

/** The unset variables that feed at least one failing path, sorted. */
export function relevantUnsetEnv(unset: Iterable<string>, failingPaths: readonly Path[]): string[] {
  return [...new Set(unset)].filter((name) => failingPaths.some((path) => feedsPath(name, path))).sort();
}
