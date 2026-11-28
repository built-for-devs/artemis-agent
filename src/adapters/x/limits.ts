// X API v2 POST /2/tweets: 100 requests per 15 minutes per user, 10,000 per 24 hours per app.
// https://docs.x.com/x-api/fundamentals/rate-limits
// The agent posts at most four an hour so approved posts read as a cadence, not a burst.
import type { ConnectorLimit } from "../types.ts";

export const xLimit: ConnectorLimit = {
  connector: "x",
  max: 4,
  windowMinutes: 60,
  unit: "post",
  documented: "POST /2/tweets: 100 per 15 minutes per user; 10,000 per 24 hours per app.",
  docUrl: "https://docs.x.com/x-api/fundamentals/rate-limits",
};
