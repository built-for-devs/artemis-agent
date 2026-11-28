// GitHub REST: 5,000 requests per hour per user token; secondary limits of 80
// content-generating requests per minute and 500 per hour.
// https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
// Opening one pull request takes 3 + one per file content-generating calls; the agent
// opens at most 10 pull requests an hour.
import type { ConnectorLimit } from "../types.ts";

export const githubLimit: ConnectorLimit = {
  connector: "github",
  max: 10,
  windowMinutes: 60,
  unit: "pull request",
  documented: "5,000 requests/hour; secondary: 80 content-generating requests/minute, 500/hour.",
  docUrl: "https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api",
};
