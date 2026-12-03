// Redaction for bug reports, then a leak scan. A report leaves the machine only after both:
// the redactor strips what it knows how to strip, and the scan blocks the report when anything
// secret- or client-shaped is still there (including shapes the redactor does not touch).
import { homedir } from "node:os";
import { secretsOf, type ArtemisConfig } from "../config.ts";
import { createRedactor, SECRET_PATTERNS } from "../gateway/redact.ts";

export interface Redaction {
  redact(text: string): string;
  /** The first rule a text breaks, or null. Names the rule only, never the matched value. */
  scan(text: string): LeakHit | null;
}

export interface LeakHit {
  rule: string;
}

export interface RedactionInput {
  config: ArtemisConfig;
  /** Product and company names from config and context (namesFrom). */
  names?: readonly string[];
  /** The home folder to replace with ~ (defaults to the current user's). */
  home?: string;
}

const SHARED_QUIVER_HOST = "www.quivergtm.dev";
const QUIVER_SUBDOMAIN = /\b(?!www\.)[a-z0-9-]+\.quivergtm\.dev\b/gi;
const AUTH_HEADER = /(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"',}]+/gi;
const BEARER = /\bbearer\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi;
const SECRET_PARAM = /([?&](?:access_token|token|api_key|apikey|key|secret|password|sig|signature|code)=)[^&\s#"']+/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_PATHS = [/\/(?:Users|home)\/[^/\s"'():]+/g, /\b[A-Za-z]:\\Users\\[^\\\s"'():]+/g];
const LONG_RUN = /[A-Za-z0-9+/=_-]{40,}/g;
const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const AWS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/;

/** Words too generic to treat as a client's name, and names the report is about. */
const GENERIC = new Set(["app", "api", "web", "www", "docs", "site", "website", "main", "blog", "the", "inc", "com", "dev", "io"]);
const ABOUT_US = /quiver|artemis|built for devs|built-for-devs|^product$/i;
const NAME_KEYS = ["productName", "product_name", "product", "companyName", "company_name", "company", "brandName", "brand", "organizationName", "name"];
const POSITIONING_NAME = /^\s*([A-Z][\w.&-]*(?:\s+[A-Z][\w.&-]*){0,2})\s+(?:is|are|helps|lets|gives|makes)\b/;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A long run is a key, not a slug or path: it mixes cases or letters and digits (and with a "/", all three). */
function looksLikeKey(run: string): boolean {
  const upper = /[A-Z]/.test(run);
  const lower = /[a-z]/.test(run);
  const digit = /\d/.test(run);
  if (run.includes("/")) return upper && lower && digit;
  return (upper && lower) || (digit && (upper || lower));
}

function quiverHost(config: ArtemisConfig): string | null {
  try {
    const host = new URL(config.quiver.url).hostname.toLowerCase();
    return host && host !== SHARED_QUIVER_HOST ? host : null;
  } catch {
    return null;
  }
}

function contextNames(context: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of NAME_KEYS) if (typeof context[key] === "string") out.push(context[key] as string);
  const org = /^org_([a-z][a-z-]{2,})$/.exec(String(context["orgId"] ?? context["org_id"] ?? ""));
  if (org) out.push(org[1]!);
  const lead = POSITIONING_NAME.exec(String(context["positioningStatement"] ?? ""));
  if (lead) out.push(lead[1]!);
  return out;
}

function configNames(config: ArtemisConfig): string[] {
  const out: string[] = [];
  for (const repo of [...config.watch.repos, ...config.watch.siteRepos]) {
    const [owner, name] = repo.split("/");
    out.push(owner!, name!, name!.replace(/-/g, " "));
  }
  const domain = config.connectors.emailFrom?.split("@")[1];
  if (domain) out.push(domain, domain.split(".")[0]!);
  return out;
}

/**
 * Product and company names to replace with [product]: repo owners and names and the sender
 * domain from the config, and name fields, the org slug and the positioning statement's
 * subject from Quiver's context. Short, generic and Quiver or Artemis names are left alone.
 */
export function namesFrom(config: ArtemisConfig, context: Record<string, unknown> = {}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...configNames(config), ...contextNames(context)]) {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (name.length < 3 || GENERIC.has(key) || ABOUT_US.test(name) || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.sort((a, b) => b.length - a.length);
}

function wordRe(name: string, flags = "gi"): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(name)}(?![A-Za-z0-9])`, flags);
}

export function createRedaction(input: RedactionInput): Redaction {
  const secrets = secretsOf(input.config);
  const logRedact = createRedactor(secrets);
  const host = quiverHost(input.config);
  const home = input.home ?? homedir();
  const names = [...(input.names ?? [])].sort((a, b) => b.length - a.length);
  // A secret cut short in an error still leaks its middle.
  const fragments = secrets.filter((s) => s.length >= 24).map((s) => s.slice(8, 20));

  const redact = (text: string): string => {
    let out = String(logRedact(text));
    out = out.replace(AUTH_HEADER, "$1[redacted]").replace(BEARER, "Bearer [redacted]");
    out = out.replace(URL_CREDENTIALS, "$1[redacted]@").replace(SECRET_PARAM, "$1[redacted]");
    out = out.replace(EMAIL, "[email]");
    if (host) out = out.replace(new RegExp(escapeRe(host), "gi"), "[workspace]");
    out = out.replace(QUIVER_SUBDOMAIN, "[workspace]");
    if (home && home !== "/") out = out.split(home).join("~");
    for (const re of HOME_PATHS) out = out.replace(re, "~");
    for (const name of names) out = out.replace(wordRe(name), "[product]");
    for (const fragment of fragments) out = out.split(fragment).join("[redacted]");
    out = out.replace(LONG_RUN, (run) => (looksLikeKey(run) ? "[redacted]" : run));
    return out.replace(LONG_HEX, "[redacted]");
  };

  const rules: [string, (text: string) => boolean][] = [
    ["secret", (t) => secrets.some((s) => t.includes(s)) || fragments.some((f) => t.includes(f))],
    ["key pattern", (t) => SECRET_PATTERNS.some((re) => new RegExp(re.source, re.flags.replace("g", "")).test(t))],
    ["private key", (t) => PRIVATE_KEY.test(t)],
    ["aws key", (t) => AWS_KEY.test(t)],
    ["jwt", (t) => JWT.test(t)],
    ["credential url", (t) => new RegExp(URL_CREDENTIALS.source, "i").test(t.replace(/\[redacted\]@/g, ""))],
    ["email", (t) => new RegExp(EMAIL.source).test(t)],
    ["workspace host", (t) => (host !== null && t.toLowerCase().includes(host)) || new RegExp(QUIVER_SUBDOMAIN.source, "i").test(t)],
    ["home path", (t) => (home !== "/" && t.includes(home)) || HOME_PATHS.some((re) => new RegExp(re.source).test(t))],
    ["name", (t) => names.some((n) => wordRe(n, "i").test(t))],
    ["long token", (t) => (t.match(LONG_RUN) ?? []).some(looksLikeKey) || new RegExp(LONG_HEX.source).test(t)],
  ];
  const scan = (text: string): LeakHit | null => {
    const hit = rules.find(([, test]) => test(text));
    return hit ? { rule: hit[0] } : null;
  };
  return { redact, scan };
}
