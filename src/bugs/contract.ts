// Hosted Quiver's report_bug tool: what the agent sends and what comes back. Every report is
// validated against this before it leaves the machine, and again before carry-out sends one a
// person approved.
import { z } from "zod";

export const REPORT_BUG_TOOL = "report_bug";

/** The carry-out action an "ask" decision carries; a yes sends its report with report_bug. */
export const REPORT_BUG_SKILL = "artemis:report-bug";

export const BUG_AREAS = ["quiver", "artemis", "artemis-agent", "unknown"] as const;
export const BUG_KINDS = ["tool_error", "run_failed", "crash", "refusal", "other"] as const;
export type BugArea = (typeof BUG_AREAS)[number];
export type BugKind = (typeof BUG_KINDS)[number];

export const TITLE_MIN = 8;
export const TITLE_MAX = 120;
export const ERROR_MAX = 4000;
export const DETAILS_MAX = 8000;
export const FINGERPRINT_PATTERN = /^[a-z0-9:_-]{8,128}$/;

const Name = z.string().min(1).max(200);

export const BugReportSchema = z
  .object({
    title: z.string().min(TITLE_MIN).max(TITLE_MAX),
    area: z.enum(BUG_AREAS),
    kind: z.enum(BUG_KINDS),
    tool: Name.optional(),
    skill: Name.optional(),
    job: Name.optional(),
    error: z.string().min(1).max(ERROR_MAX),
    details: z.string().max(DETAILS_MAX).optional(),
    versions: z
      .object({ quiver_catalog: z.string().max(100).optional(), artemis_agent: z.string().max(100).optional(), node: z.string().max(100).optional() })
      .strict()
      .optional(),
    fingerprint: z.string().regex(FINGERPRINT_PATTERN),
  })
  .strict();
export type BugReport = z.infer<typeof BugReportSchema>;

export const BugReportResultSchema = z
  .object({
    status: z.enum(["filed", "duplicate", "disabled"]),
    issue_identifier: z.string().nullish(),
    issue_url: z.string().nullish(),
  })
  .loose();
export type BugReportResult = z.infer<typeof BugReportResultSchema>;
