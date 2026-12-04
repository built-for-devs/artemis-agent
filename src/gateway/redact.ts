// Removes keys and tokens from anything before it is logged or exported.
import type { Message } from "./types.ts";

/** Key and token shapes redacted from every log line and bug report. */
export const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-(proj-|or-v1-)?[A-Za-z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /re_[A-Za-z0-9_]{16,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /\b[srp]k_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\bSG\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bSG\.[A-Za-z0-9_.-]{20,}/g,
  /\bya29\.[A-Za-z0-9_.-]{1,4096}/g,
  /hooks\.slack\.com\/(?:services|workflows|triggers)\/[^\s"'<>)]{1,512}/gi,
  /(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

const SENSITIVE_KEYS = /^(authorization|x-treg-token|api[-_]?key|token|secret|password|cookie)$/i;

export type Redactor = (value: unknown) => unknown;

export function createRedactor(secrets: string[]): Redactor {
  const exact = [...new Set(secrets.filter((s) => s.length >= 6))].sort((a, b) => b.length - a.length);
  const redactString = (s: string): string => {
    let out = s;
    for (const secret of exact) out = out.split(secret).join("[redacted]");
    for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
    return out;
  };
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return redactString(value);
    if (depth > 12 || value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.test(k) && typeof v === "string" ? "[redacted]" : walk(v, depth + 1);
    }
    return out;
  };
  return (value) => walk(value, 0);
}

/** Tools whose results are connector data (patches, repo files): never written to a log, whatever logs.content says. */
export const UNLOGGED_TOOL_RESULTS: readonly string[] = Object.freeze(["github_commit", "github_compare", "github_file", "github_tree", "github_pr", "github_releases"]);

/** Messages as they may be logged: connector tool results replaced by their size. */
export function loggableMessages(messages: Message[]): Message[] {
  return messages.map((m) => ({
    ...m,
    content: m.content.map((p) =>
      p.type === "tool_result" && UNLOGGED_TOOL_RESULTS.includes(p.name) ? { ...p, output: `[${p.name} result omitted: ${p.output.length} chars]` } : p,
    ),
  }));
}
