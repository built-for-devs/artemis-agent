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

/** A semantic version: 1.2.3, 1.2.3-beta.1, 1.2.3+build.5. */
const SEMVER = String.raw`\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?`;
/** A git commit at a length git prints: short (7 or 12), SHA-1 (40) or SHA-256 (64) lowercase hex. */
const COMMIT_HEX = "(?:[0-9a-f]{7}|[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})";
export const COMMIT = new RegExp(`^${COMMIT_HEX}$`);
/**
 * The Quiver catalog's version: a git commit, the catalog's semver, or "local" (what an
 * unversioned catalog checkout reports, and what reports saved before this check carry).
 */
export const CATALOG_VERSION = new RegExp(`^(?:${COMMIT_HEX}|${SEMVER}|local)$`);
export const AGENT_VERSION = new RegExp(`^${SEMVER}$`);
export const NODE_VERSION = new RegExp(`^v${SEMVER}$`);

/**
 * The versions block. The agent sets every field itself and each must match its format
 * exactly. The leak scan still reads every version except a bare commit, because a semver's
 * pre-release or build label is free text that could name a client.
 */
export const VersionsSchema = z
  .object({
    quiver_catalog: z.string().regex(CATALOG_VERSION).optional(),
    artemis_agent: z.string().regex(AGENT_VERSION).optional(),
    node: z.string().regex(NODE_VERSION).optional(),
  })
  .strict();
export type Versions = z.infer<typeof VersionsSchema>;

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
    versions: VersionsSchema.optional(),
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
