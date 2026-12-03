// A stable fingerprint for a bug: the same failure on any machine, on any day, hashes the same.
// The error is normalized first so ids, numbers, timestamps and URLs do not split one bug into many.
import { createHash } from "node:crypto";
import type { BugArea, BugKind } from "./contract.ts";

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?\b/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** A token that mixes letters and digits (dec_12, run_9f8e, a hex id). */
const MIXED_ID = /\b(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]+\b/gi;
const NUMBER = /\d+(?:\.\d+)?/g;
/** Quoted or echoed content (and the redactor's placeholders for it). */
const QUOTED = /(^|[\s(\[{:=,])(?:'[^'\n]*'|"[^"\n]*"|`[^`\n]*`)(?=$|[\s)\]},.;:!?])/g;
const PLACEHOLDER = /\[(?:value|redacted|product|domain|host|ip|phone|path|email|workspace)\]/g;
const MAX_NORMALIZED = 300;

/** The error with quoted content, ids, numbers, timestamps and URLs replaced by placeholders, lowercased. */
export function normalizeError(error: string): string {
  return error
    .replace(QUOTED, "$1<value>")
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

export interface FingerprintInput {
  area: BugArea;
  kind: BugKind;
  tool?: string | undefined;
  /** The skill, or the job when there is no skill. */
  subject?: string | undefined;
  /** The redacted error; normalized here. */
  error: string;
}

/** `<area>:<kind>:<16 hex>`, which fits report_bug's [a-z0-9:_-]{8,128}. */
export function fingerprintOf(input: FingerprintInput): string {
  const key = [input.area, input.kind, input.tool ?? "", input.subject ?? "", normalizeError(input.error)].join("\n");
  return `${input.area}:${input.kind}:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}
