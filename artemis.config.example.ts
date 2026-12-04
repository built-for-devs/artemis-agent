// Copy to artemis.config.ts and edit. Every secret comes from the host's environment.
// Hosted deploys that do not commit artemis.config.ts use this file as it is.
import { defineConfig, env } from "./src/index.ts";

const list = (value: string | undefined): string[] => (value ? value.split(",").map((s) => s.trim()).filter(Boolean) : []);

export default defineConfig({
  quiver: { url: env("QUIVER_MCP_URL") ?? "https://www.quivergtm.dev/api/mcp", key: env("QUIVER_AGENT_KEY") ?? "" },
  models: {
    provider: "anthropic",
    design: "claude-opus-5-5",
    draft: "claude-sonnet-5-5",
    judge: "claude-haiku-5-5",
    keys: {
      anthropic: env("ANTHROPIC_API_KEY"),
      openai: env("OPENAI_API_KEY"),
      google: env("GEMINI_API_KEY"),
      openrouter: env("OPENROUTER_API_KEY"),
    },
    spend: { perJobUsd: 2, perDayUsd: 20 },
  },
  host: (env("ARTEMIS_HOST") as "local" | "vercel" | "netlify" | "railway" | undefined) ?? "local",
  scoring: { high: 8, low: 5 },
  carryout: { everyMinutes: 30 },
  watch: { repos: list(env("ARTEMIS_WATCH_REPOS")), branch: "main", deployHookSecret: env("DEPLOY_HOOK_SECRET") },
  product: { repos: list(env("ARTEMIS_PRODUCT_REPOS")), sites: list(env("ARTEMIS_PRODUCT_SITES")) },
  connectors: {
    github: env("GITHUB_TOKEN"),
    linkedin: env("LINKEDIN_TOKEN"),
    linkedinAuthor: env("LINKEDIN_AUTHOR_URN"),
    x: env("X_TOKEN"),
    email: env("RESEND_API_KEY"),
    emailFrom: env("ARTEMIS_EMAIL_FROM"),
  },
  treg: { token: env("TREG_TOKEN"), org: env("TREG_ORG") },
  notify: { webhook: env("ARTEMIS_NOTIFY_WEBHOOK") },
  timezone: env("ARTEMIS_TIMEZONE") ?? "Europe/Dublin",
});
