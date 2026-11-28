// Resend: 10 requests per second per team, shared across API keys; 429 with retry-after.
// https://resend.com/docs/api-reference/rate-limit
// Carry-out sends one decision's email at a time; the ceiling caps sends per minute.
import type { ConnectorLimit } from "../types.ts";

export const emailLimit: ConnectorLimit = {
  connector: "email",
  max: 30,
  windowMinutes: 1,
  unit: "send",
  documented: "10 requests per second per team (Resend default).",
  docUrl: "https://resend.com/docs/api-reference/rate-limit",
};
