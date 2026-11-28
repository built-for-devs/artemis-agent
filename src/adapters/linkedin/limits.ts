// LinkedIn does not publish numeric limits: they are per application and per member per
// 24 hours, reset at midnight UTC, and shown only in the app's Developer Portal Analytics tab.
// https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/rate-limits
// The ceiling below is the agent's own: two posts an hour keeps a day of approvals well
// under any member quota and spreads a morning of yeses across the day.
import type { ConnectorLimit } from "../types.ts";

export const linkedinLimit: ConnectorLimit = {
  connector: "linkedin",
  max: 2,
  windowMinutes: 60,
  unit: "post",
  documented: "Per-app and per-member daily limits, not published; read them in the Developer Portal Analytics tab.",
  docUrl: "https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/rate-limits",
};
