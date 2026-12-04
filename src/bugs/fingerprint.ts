// A stable fingerprint for a bug: the same failure on any machine, on any day, hashes the same.
// The error is normalized first so ids, numbers, timestamps and URLs do not split one bug into many.
import { createHash } from "node:crypto";
import type { BugArea, BugKind } from "./contract.ts";
import { replaceQuoted } from "./quotes.ts";
import { prepareText } from "./redact.ts";

const URL_RE = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>)]{1,2048}/gi;
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?\b/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** A token that mixes letters and digits (dec_12, run_9f8e, a hex id). */
const MIXED_ID = /\b(?=[\w-]{0,64}[a-z])(?=[\w-]{0,64}\d)[\w-]{1,128}\b/gi;
const NUMBER = /\d+(?:\.\d+)?/g;
/** The redactor's placeholders. */
const PLACEHOLDER = /\[(?:value|redacted|product|domain|host|ip|phone|path|email|workspace)\]/g;
const MAX_NORMALIZED = 300;

/** The error with quoted content, ids, numbers, timestamps and URLs replaced by placeholders, lowercased. */
export function normalizeError(error: string): string {
  // Every quote style the redactor knows (smart, guillemets, CJK, backticks) becomes one placeholder.
  return replaceQuoted(prepareText(error), "<value>")
    .replace(PLACEHOLDER, "<value>")
    .toLowerCase()
    .replace(URL_RE, "<url>")
    .replace(ISO_TIME, "<time>")
    .replace(UUID, "<id>")
    .replace(MIXED_ID, "<id>")
    .replace(NUMBER, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NORMALIZED);
}

/** How many of the package's own stack frames (from the top) identify a bug. */
export const FINGERPRINT_FRAMES = 3;

export interface FingerprintInput {
  area: BugArea;
  kind: BugKind;
  tool?: string | undefined;
  /** The error's type (class name), when known. */
  errorType?: string | undefined;
  /** The error's code or HTTP status, when there is one. */
  code?: string | undefined;
  /** The package's own stack frames, top first; only the first few count. */
  frames?: readonly string[] | undefined;
  /** The redacted error; normalized here. */
  error: string;
}

/**
 * `<area>:<kind>:<16 hex>`, which fits report_bug's [a-z0-9:_-]{8,128}. The skill and job are
 * not part of it: the same agent bug hit by several jobs is one bug, raised as one decision.
 */
export function fingerprintOf(input: FingerprintInput): string {
  const frames = (input.frames ?? []).slice(0, FINGERPRINT_FRAMES).join("|");
  const key = [input.area, input.kind, input.tool ?? "", input.errorType ?? "", input.code ?? "", frames, normalizeError(input.error)].join("\n");
  return `${input.area}:${input.kind}:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}
