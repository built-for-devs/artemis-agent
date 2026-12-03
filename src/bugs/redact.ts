// Redaction for bug reports, then a leak scan. The redactor is an ordered list of named
// stages; the scan reuses them (a stage that would still change the text is a hit) and adds
// shapes no stage strips (private keys, AWS keys, JWTs). A report leaves the machine only
// when every stage has run and the scan finds nothing.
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
  /** Product, company, customer and competitor names (namesFrom). */
  names?: readonly string[];
  /** The client's registrable domains (domainsFrom). Defaults to the config's. */
  domains?: readonly string[];
  /** The home folder (defaults to the current user's). */
  home?: string;
}

/** What the redactor strips, in words: the README and the fallback issue footer use this. */
export const STRIPPED =
  "Stripped before this report left the machine: keys and tokens from the config and key shapes (Stripe, GitHub, Slack, OpenAI, Anthropic, Google, Resend); Authorization, Cookie, Set-Cookie and x-api-key values; URL parameters and key=value, key: value and JSON pairs whose name looks secret; URL credentials; emails; base64 and hex runs of 24 or more characters; IP addresses; phone numbers; the Quiver workspace host; the client's domains and subdomains and internal hostnames; file paths; quoted values; and product, company, customer, competitor and case-study names from the config and Quiver's context.";

const SECRET_WORD = "(?:secret|token|passw(?:or)?d|pwd|key|sig|signature|auth|session|credential|cookie)";
const SECRET_NAME = `[A-Za-z0-9_.-]*${SECRET_WORD}[A-Za-z0-9_.-]*`;
const PARAM_NAME = `[A-Za-z0-9_.-]*(?:${SECRET_WORD.slice(3, -1)}|code)[A-Za-z0-9_.-]*`;

const HEADER = /\b(authorization|proxy-authorization|x-api-key|x-auth-token|set-cookie|cookie)(["']?\s*[:=]\s*)[^\n]*/gi;
const URL_PARAM = new RegExp(`([?&;]${PARAM_NAME}=)[^&\\s#"']*`, "gi");
const JSON_PAIR = new RegExp(`(["']${SECRET_NAME}["']\\s*:\\s*)("(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|[^\\s,}\\]]+)`, "gi");
const EQ_PAIR = new RegExp(`(\\b${SECRET_NAME}\\s*=\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s"'&,;]+)`, "gi");
const COLON_PAIR = new RegExp(`(\\b${SECRET_NAME}\\s*:[ \\t]*)("[^"\\n]*"|'[^'\\n]*'|[^\\s,;}]+)`, "gi");
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
/** Quoted text in an error is usually the user's own content echoed back. */
const QUOTED = /(^|[\s(\[{:=,])(?:'[^'\n]*'|"[^"\n]*"|`[^`\n]*`)(?=$|[\s)\]},.;:!?])/g;
const QUIVER_SUBDOMAIN = /\b(?!www\.)[a-z0-9-]+\.quivergtm\.dev\b/gi;
const SHARED_QUIVER_HOST = "www.quivergtm.dev";
const INTERNAL_HOST = /\b(?:[a-z0-9-]+\.)+(?:internal|local|lan|intranet|corp)\b(?:\.[a-z0-9-]+)*/gi;
const IPV4 = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const IPV6_FULL = /(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi;
/** A compressed IPv6 address: it has "::" and at least one group (a port after an IPv4 is not one). */
const IPV6_SHORT = /(?<![\w:])(?=[0-9a-f:]*[0-9a-f])(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?![\w:])/gi;
const PHONE = /(?<![\w+])(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\w)/g;
const WINDOWS_HOME = /\b[A-Za-z]:\\Users\\[^\\\n"'<>|]*(?:\\[^\\\n"'<>|]*)*/gi;
const WINDOWS_PATH = /\b[A-Za-z]:\\(?:[^\\\s"'<>|]+\\?)*/g;
/** An absolute path of two or more segments, not part of a URL or a relative path. */
const POSIX_PATH = /(?<![\w.~:/\]])\/[^\s"'`()<>:,;/]+(?:\/[^\s"'`()<>:,;/]+)+/g;
const LONG_RUN = /[A-Za-z0-9+/=_-]{24,}/g;
const LONG_HEX = /\b[0-9a-fA-F]{24,}\b/g;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const AWS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/;

/** Words too common to treat as a client's name; a name made only of these is skipped. */
const GENERIC = new Set(
  "a an and of the for to in on at by with inc llc ltd corp co company group agent agents app apps api web webapp site website docs doc blog main core server client clients frontend backend service services platform mobile marketing monorepo repo infra infrastructure config scripts test tests demo data cli sdk worker workers jobs admin dashboard landing home www product products team teams engineer engineers engineering webhook webhooks plugin plugins site-repo".split(" "),
);
const ABOUT_US = /quiver|artemis|built for devs|built-for-devs/i;
const NAME_KEY = /(name|company|customer|source|competitor|product|brand|client|organization|org)$|^(name|company|customer|source|competitor|product|brand|client)/i;
const NOT_NAME_KEY = /(category|type|model|description|statement|url|website|domain|notes?|id|count|status)$/i;
const URL_KEY = /(url|website|domain|homepage|site|link)s?$/i;
const POSITIONING_NAME = /^\s*([A-Z][\w.&-]*(?:\s+[A-Z][\w.&-]*){0,2})\s+(?:is|are|helps|lets|gives|makes)\b/;
const LEADING_CAPS = /^([A-Z][\w.&-]*(?:\s+[A-Z][\w.&-]*)*)/;
/** "Globex Corporation" is also written "Globex". */
const COMPANY_SUFFIX = /^(.+?)\s+(?:corporation|corp\.?|inc\.?|incorporated|llc|ltd\.?|limited|co\.?|company|gmbh|ag|plc|group|labs|technologies|software|systems|holdings)$/i;
/** Domains that are not the client's. */
const PUBLIC_DOMAINS = new Set(["github.com", "githubusercontent.com", "linkedin.com", "x.com", "twitter.com", "google.com", "youtube.com", "slack.com", "quivergtm.dev", "npmjs.com", "nodejs.org", "anthropic.com", "openai.com", "example.com", "example.org", "builtfor.dev"]);
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A long run is a key, not a word or slug: it mixes letters and digits, or cases with base64 padding (with a "/", all three). */
function looksLikeKey(run: string): boolean {
  const upper = /[A-Z]/.test(run);
  const lower = /[a-z]/.test(run);
  const digit = /\d/.test(run);
  if (run.includes("/")) return upper && lower && digit;
  return (digit && (upper || lower)) || (upper && lower && /[+=]/.test(run));
}

function isGeneric(name: string): boolean {
  const words = name.toLowerCase().split(/[\s_-]+/).filter(Boolean);
  return words.length === 0 || words.every((w) => GENERIC.has(w));
}

function keepName(name: string): boolean {
  return name.length >= 4 && !isGeneric(name) && !ABOUT_US.test(name) && name.split(/\s+/).length <= 6 && name.length <= 60 && !/^https?:/i.test(name);
}

/** The registrable part of a host: acme.co.uk, relaywire.io. */
export function registrableDomain(host: string): string | null {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (labels.length < 2 || !/^[a-z]{2,}$/.test(labels.at(-1)!)) return null;
  const take = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-take).join(".");
}

function hostOf(value: string): string | null {
  const email = /@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(value);
  if (email) return email[1]!;
  try {
    return new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`).hostname || null;
  } catch {
    return null;
  }
}

function addDomain(out: Set<string>, value: string | undefined): void {
  if (!value) return;
  const host = hostOf(value.trim());
  const domain = host ? registrableDomain(host) : null;
  if (domain && !PUBLIC_DOMAINS.has(domain)) out.add(domain);
}

/** Walks the context: name-like keys give names, URL-like keys and URLs or emails anywhere give domains. */
function walkContext(value: unknown, key: string, names: string[], domains: Set<string>, depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (URL_KEY.test(key) || /^https?:\/\//i.test(value)) addDomain(domains, value);
    for (const m of value.matchAll(/https?:\/\/[^\s"'<>)]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) addDomain(domains, m[0]);
    if (NAME_KEY.test(key) && !NOT_NAME_KEY.test(key)) {
      names.push(value);
      const lead = LEADING_CAPS.exec(value.trim());
      if (lead && lead[1] !== value.trim()) names.push(lead[1]!);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) walkContext(v, key, names, domains, depth + 1);
    return;
  }
  if (typeof value === "object") for (const [k, v] of Object.entries(value)) walkContext(v, k, names, domains, depth + 1);
}

function dedupeNames(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const withStems = raw.flatMap((r) => {
    const stem = COMPANY_SUFFIX.exec(r.trim());
    return stem ? [r, stem[1]!] : [r];
  });
  for (const r of withStems) {
    const name = r.trim();
    const key = name.toLowerCase();
    if (!keepName(name) || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.sort((a, b) => b.length - a.length);
}

/** Names Quiver's context gives: every string under a name-like key, the org slug and the positioning statement's subject. */
export function namesFromContext(context: Record<string, unknown>): string[] {
  const names: string[] = [];
  walkContext(context, "", names, new Set());
  const org = /^org_([a-z][a-z-]{3,})$/.exec(String(context["orgId"] ?? context["org_id"] ?? ""));
  if (org) names.push(org[1]!);
  const lead = POSITIONING_NAME.exec(String(context["positioningStatement"] ?? ""));
  if (lead) names.push(lead[1]!);
  return dedupeNames(names);
}

function configNames(config: ArtemisConfig): string[] {
  const out: string[] = [];
  for (const repo of [...config.watch.repos, ...config.watch.siteRepos]) {
    const [owner, name] = repo.split("/");
    out.push(owner!, name!, name!.replace(/-/g, " "));
  }
  const domain = config.connectors.emailFrom?.split("@")[1];
  if (domain) out.push(domain.split(".")[0]!);
  return out;
}

/**
 * Names to replace with [product]: repo owners and names and the sender domain's name from the
 * config, and every name-like value in Quiver's context (product, company, customer, competitor,
 * case-study source). Names under 4 characters, generic words and Quiver or Artemis are skipped.
 */
export function namesFrom(config: ArtemisConfig, context: Record<string, unknown> = {}): string[] {
  return dedupeNames([...configNames(config), ...namesFromContext(context)]);
}

/** The client's registrable domains: the sender, email lists and a private Quiver host from the config, and URLs and emails in the context. */
export function domainsFrom(config: ArtemisConfig, context: Record<string, unknown> = {}): string[] {
  const out = new Set<string>();
  addDomain(out, config.connectors.emailFrom);
  for (const list of Object.values(config.connectors.emailLists)) for (const email of list) addDomain(out, email);
  const quiver = hostOf(config.quiver.url);
  if (quiver && quiver !== SHARED_QUIVER_HOST) addDomain(out, quiver);
  walkContext(context, "", [], out);
  return [...out].sort((a, b) => b.length - a.length);
}

function quiverHost(config: ArtemisConfig): string | null {
  const host = hostOf(config.quiver.url)?.toLowerCase();
  return host && host !== SHARED_QUIVER_HOST ? host : null;
}

function wordRe(name: string, flags = "gi"): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(name)}(?![A-Za-z0-9])`, flags);
}

interface Stage {
  rule: string;
  apply(text: string): string;
}

export function createRedaction(input: RedactionInput): Redaction {
  const secrets = secretsOf(input.config);
  const logRedact = createRedactor(secrets);
  const host = quiverHost(input.config);
  const home = input.home ?? homedir();
  const names = dedupeNames(input.names ?? []);
  const domains = input.domains ?? domainsFrom(input.config);
  // A secret cut short in an error still leaks its middle.
  const fragments = secrets.filter((s) => s.length >= 24).map((s) => s.slice(8, 20));
  // The home folder and everything under it, in either separator style.
  const homeRe = home && home !== "/" ? new RegExp(`${escapeRe(home)}(?:[\\\\/][^\\s"'\`()<>:,;]*)?`, "g") : null;
  const domainRes = domains.map((d) => new RegExp(`(?<![\\w.-])(?:[a-z0-9-]+\\.)*${escapeRe(d)}(?![\\w-])`, "gi"));

  const stages: Stage[] = [
    { rule: "secret", apply: (t) => fragments.reduce((s, f) => s.split(f).join("[redacted]"), String(logRedact(t))) },
    { rule: "auth header", apply: (t) => t.replace(HEADER, "$1$2[redacted]") },
    { rule: "secret parameter", apply: (t) => t.replace(URL_PARAM, "$1[redacted]") },
    { rule: "secret pair", apply: (t) => t.replace(JSON_PAIR, '$1"[redacted]"').replace(EQ_PAIR, "$1[redacted]").replace(COLON_PAIR, "$1[redacted]") },
    { rule: "credential url", apply: (t) => t.replace(URL_CREDENTIALS, "$1[redacted]@") },
    { rule: "email", apply: (t) => t.replace(EMAIL, "[email]") },
    { rule: "quoted value", apply: (t) => t.replace(QUOTED, "$1[value]") },
    { rule: "workspace host", apply: (t) => (host ? t.replace(new RegExp(escapeRe(host), "gi"), "[workspace]") : t).replace(QUIVER_SUBDOMAIN, "[workspace]") },
    { rule: "client domain", apply: (t) => domainRes.reduce((s, re) => s.replace(re, "[domain]"), t) },
    { rule: "internal host", apply: (t) => t.replace(INTERNAL_HOST, "[host]") },
    { rule: "ip address", apply: (t) => t.replace(IPV4, "[ip]").replace(IPV6_FULL, "[ip]").replace(IPV6_SHORT, "[ip]") },
    { rule: "phone", apply: (t) => t.replace(PHONE, "[phone]") },
    { rule: "home path", apply: (t) => (homeRe ? t.replace(homeRe, "[path]") : t) },
    { rule: "path", apply: (t) => t.replace(WINDOWS_HOME, "[path]").replace(WINDOWS_PATH, "[path]").replace(POSIX_PATH, "[path]") },
    { rule: "name", apply: (t) => names.reduce((s, n) => s.replace(wordRe(n), "[product]"), t) },
    { rule: "long token", apply: (t) => t.replace(LONG_RUN, (run) => (looksLikeKey(run) ? "[redacted]" : run)).replace(LONG_HEX, "[redacted]") },
  ];
  const detectOnly: [string, (text: string) => boolean][] = [
    ["secret", (t) => secrets.some((s) => t.includes(s))],
    ["key pattern", (t) => SECRET_PATTERNS.some((re) => new RegExp(re.source, re.flags.replace("g", "")).test(t))],
    ["private key", (t) => PRIVATE_KEY.test(t)],
    ["aws key", (t) => AWS_KEY.test(t)],
    ["jwt", (t) => JWT.test(t)],
  ];

  const redact = (text: string): string => stages.reduce((s, stage) => stage.apply(s), text);
  const scan = (text: string): LeakHit | null => {
    const detected = detectOnly.find(([, test]) => test(text));
    if (detected) return { rule: detected[0] };
    const stage = stages.find((s) => s.apply(text) !== text);
    return stage ? { rule: stage.rule } : null;
  };
  return { redact, scan };
}
