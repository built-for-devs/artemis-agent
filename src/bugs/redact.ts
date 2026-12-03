// Redaction for bug reports, then a leak scan. The redactor is an ordered list of named
// stages; the scan reuses them (a stage that would still change the text is a hit) and adds
// shapes no stage strips. Every input is clamped to 16 KB and normalized (NFKC, zero-width
// characters removed) first, and every pattern's repetition is bounded, so neither redact nor
// scan can be made slow by a crafted error.
import { homedir } from "node:os";
import { secretsOf, type ArtemisConfig } from "../config.ts";
import { createRedactor, SECRET_PATTERNS } from "../gateway/redact.ts";
import { replaceQuoted } from "./quotes.ts";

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

/** The most of any one string that is redacted or scanned; the rest is dropped. */
export const MAX_REDACT_INPUT = 16 * 1024;
const CUT_MARK = " [cut at 16 KB]";

/** What the redactor strips, in words: the README and the fallback issue footer use this. */
export const STRIPPED =
  "Stripped before this report left the machine: keys and tokens from the config and key shapes (Stripe, GitHub, Slack, SendGrid, OpenAI, Anthropic, Google, Resend), PEM blocks and Slack webhook paths; Authorization, Cookie, Set-Cookie and x-api-key values; values of credential command-line flags (-u and --user, --password, --pass, --token, --secret, --api-key, --key, -p after mysql, mysqldump, mysqladmin and mariadb) and PGPASSWORD; URL parameters and key=value, key: value and JSON pairs (escaped or not) whose name looks secret; URL credentials; emails; base64 and hex runs of 24 or more characters; IP addresses; phone numbers; the Quiver workspace host; the client's domains and subdomains and internal hostnames; file paths and ~user paths; quoted values; and product, company, customer, competitor and case-study names from the config and Quiver's context, including spaced, split and affixed spellings.";

const SECRET_WORD = "(?:secret|token|pass|pwd|creds?|credential|private|key|sig|signature|auth|session|cookie|pat(?![a-z]))";
const NAME_CH = "[A-Za-z0-9_.-]{0,64}";
const SECRET_NAME = `${NAME_CH}${SECRET_WORD}${NAME_CH}`;
const PARAM_NAME = `${NAME_CH}(?:${SECRET_WORD.slice(3, -1)}|code)${NAME_CH}`;

const ZERO_WIDTH = /[­᠎​-‏‪-‮⁠-⁤﻿]/g;
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]{1,60}-----[\s\S]{0,12000}?-----END [A-Z0-9 ]{1,60}-----/g;
const PEM_OPEN = /-----BEGIN [A-Z0-9 ]{1,60}-----[\s\S]*$/;
const PEM_HEADER = /-----(?:BEGIN|END) [A-Z0-9 ]{1,60}-----/;
const HEADER = /\b(authorization|proxy-authorization|x-api-key|x-auth-token|set-cookie|cookie)(["']?\s{0,8}[:=]\s{0,8})[^\n]*/gi;
/** A shell argument: quoted, or a run of non-space characters. */
const ARG = `("[^"\\n]{0,1024}"|'[^'\\n]{0,1024}'|[^\\s"']{1,1024})`;
/** Credential flags in "--flag value" and "--flag=value" forms (hosted Quiver's CLI-flag rule); -u takes the whole user:pass. */
const CLI_FLAG = new RegExp(`(^|[\\s;|&(])(-u|--user|--password|--pass|--token|--secret|--api-key|--key)(=|[ \\t]{1,8})(?!-)${ARG}`, "g");
/** A MySQL-family command, up to the end of that command. Only there is -p a password; elsewhere it is a port. */
const MYSQL_COMMAND = /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n;|&]{0,2048}/g;
const MYSQL_P_SPACED = new RegExp(`(\\s-p[ \\t]{1,8})(?!-)${ARG}`, "g");
const MYSQL_P_ATTACHED = /(\s-p)(?=[^\s-])\S{1,1024}/g;
const PGPASSWORD = new RegExp(`\\b(PGPASSWORD=)${ARG}`, "g");
const URL_PARAM = new RegExp(`([?&;]${PARAM_NAME}=)[^&\\s#"']{0,2048}`, "gi");
const ESCAPED_JSON_PAIR = new RegExp(`(\\\\["']${SECRET_NAME}\\\\["']\\s{0,8}:\\s{0,8})(\\\\"(?:(?!\\\\")[^\\n]){0,2048}\\\\"|[^\\s,}\\]\\\\]{1,2048})`, "gi");
const JSON_PAIR = new RegExp(`(["']${SECRET_NAME}["']\\s{0,8}:\\s{0,8})("(?:[^"\\\\\\n]|\\\\.){0,2048}"|'[^'\\n]{0,2048}'|[^\\s,}\\]]{1,2048})`, "gi");
const EQ_PAIR = new RegExp(`(\\b${SECRET_NAME}\\s{0,8}=\\s{0,8})("[^"\\n]{0,2048}"|'[^'\\n]{0,2048}'|[^\\s"'&,;]{1,2048})`, "gi");
const COLON_PAIR = new RegExp(`(\\b${SECRET_NAME}\\s{0,8}:[ \\t]{0,8})("[^"\\n]{0,2048}"|'[^'\\n]{0,2048}'|[^\\s,;}]{1,2048})`, "gi");
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@"']{1,256}@/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}\b/g;
const QUIVER_SUBDOMAIN = /(?<![a-z0-9.-])(?!www\.)[a-z0-9-]{1,63}\.quivergtm\.dev\b/gi;
const SHARED_QUIVER_HOST = "www.quivergtm.dev";
const INTERNAL_HOST = /(?<![a-z0-9.-])(?:[a-z0-9-]{1,63}\.){1,8}(?:internal|local|lan|intranet|corp)\b(?:\.[a-z0-9-]{1,63}){0,8}/gi;
const IPV4 = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const IPV6_FULL = /(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi;
/** A compressed IPv6 address: it has "::" and at least one group (a port after an IPv4 is not one). */
const IPV6_SHORT = /(?<![\w:])(?=[0-9a-f:]{0,40}[0-9a-f])(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,7})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,7})?(?![\w:])/gi;
const PHONE_KEY = /(\b(?:phone|tel|telephone|mobile|cell|fax|whatsapp|sms)[A-Za-z_-]{0,20}["']?\s{0,8}[:=]\s{0,8}["']?)\+?[\d().\s-]{7,24}\d/gi;
const PHONE_US = /(?<![\w+])(?:\+1[\s.-]?)?(?:\(\d{3}\)[\s.-]?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?!\w)/g;
const PHONE_INTL = /(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,5}\)?){2,6}(?!\w)/g;
const WINDOWS_HOME = /\b[A-Za-z]:\\Users\\[^\\\n"'<>|]{0,255}(?:\\[^\\\n"'<>|]{0,255}){0,32}/gi;
const WINDOWS_PATH = /\b[A-Za-z]:\\(?:[^\\\s"'<>|]{1,255}\\?){0,32}/g;
/** ~user and ~/ paths: the user name and everything after it. */
const TILDE_PATH = /(?<![\w~])~(?:[A-Za-z][\w.-]{0,31})?\/[^\s"'`()<>:,;]{0,1024}|(?<![\w~])~[A-Za-z][\w.-]{0,31}(?![\w/])/g;
/** An absolute path of two or more segments, not part of a URL or a relative path. */
const POSIX_PATH = /(?<![\w.~:/\]])\/[^\s"'`()<>:,;/]{1,255}(?:\/[^\s"'`()<>:,;/]{1,255}){1,32}/g;
const LONG_RUN = /[A-Za-z0-9+/=_-]{24,}/g;
const LONG_HEX = /\b[0-9a-fA-F]{24,}\b/g;
const AWS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/;
/** Between the letters of a name: spaces, newlines, hyphens, dots or underscores, a few at most. */
const NAME_SEP = "[\\s_.\\u2010-\\u2015-]{0,3}";
const NAME_AFFIX = "[\\p{L}\\p{N}]{0,32}";

/** Words too common to treat as a client's name; a name made only of these is skipped. */
const GENERIC = new Set(
  (
    "a an and of the for to in on at by with inc llc ltd corp co company group agent agents app apps api web webapp site website docs doc blog main core server client clients frontend backend service services platform mobile marketing monorepo repo infra infrastructure config scripts test tests demo data cli sdk worker workers jobs admin dashboard landing home www product products team teams engineer engineers engineering webhook webhooks plugin plugins " +
    "general united first national global american international digital new open smart best great north south east west central cloud tech technology technologies software systems solutions labs studio studios media health capital partners ventures network networks energy financial bank green blue red black white case study studies customer customers source"
  ).split(" "),
);
const ABOUT_US = /quiver|artemis|built for devs|built-for-devs/i;
const NAME_KEY = /(name|company|customer|source|competitor|product|brand|client|organization|org)$|^(name|company|customer|source|competitor|product|brand|client)/i;
const NOT_NAME_KEY = /(category|type|model|description|statement|url|website|domain|notes?|id|count|status)$/i;
const URL_KEY = /(url|website|domain|homepage|site|link)s?$/i;
const POSITIONING_NAME = /^\s*([A-Z][\w.&-]{0,40}(?:\s+[A-Z][\w.&-]{0,40}){0,2})\s+(?:is|are|helps|lets|gives|makes)\b/;
const LEADING_CAPS = /^([A-Z][\w.&-]{0,40}(?:\s+[A-Z][\w.&-]{0,40}){0,6})/;
/** "Globex Corporation" is also written "Globex". */
const COMPANY_SUFFIX = /^(.{1,60}?)\s+(?:corporation|corp\.?|inc\.?|incorporated|llc|ltd\.?|limited|co\.?|company|gmbh|ag|plc|group|labs|technologies|software|systems|holdings)$/i;
/** Domains that are not the client's. */
const PUBLIC_DOMAINS = new Set(["github.com", "githubusercontent.com", "linkedin.com", "x.com", "twitter.com", "google.com", "youtube.com", "slack.com", "quivergtm.dev", "npmjs.com", "nodejs.org", "anthropic.com", "openai.com", "example.com", "example.org", "builtfor.dev"]);
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The text as it is redacted and scanned: at most 16 KB, NFKC, without zero-width characters. */
export function prepareText(text: string): string {
  const clamped = text.length > MAX_REDACT_INPUT ? `${text.slice(0, MAX_REDACT_INPUT)}${CUT_MARK}` : text;
  return clamped.normalize("NFKC").replace(ZERO_WIDTH, "");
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

/** The letters and digits of a name, lowercased: what name matching compares. */
function squash(text: string): string {
  return text.normalize("NFKC").replace(ZERO_WIDTH, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** The registrable part of a host: acme.co.uk, relaywire.io. */
export function registrableDomain(host: string): string | null {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (labels.length < 2 || !/^[a-z]{2,}$/.test(labels.at(-1)!)) return null;
  const take = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-take).join(".");
}

function hostOf(value: string): string | null {
  const email = /@([A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24})\b/.exec(value.slice(0, 2048));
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
    const text = value.slice(0, 4096);
    if (URL_KEY.test(key) || /^https?:\/\//i.test(text)) addDomain(domains, text);
    for (const m of text.matchAll(/https?:\/\/[^\s"'<>)]{1,512}|[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/g)) addDomain(domains, m[0]);
    if (NAME_KEY.test(key) && !NOT_NAME_KEY.test(key)) {
      names.push(text);
      const lead = LEADING_CAPS.exec(text.trim());
      if (lead && lead[1] !== text.trim()) names.push(lead[1]!);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) walkContext(v, key, names, domains, depth + 1);
    return;
  }
  if (typeof value === "object") for (const [k, v] of Object.entries(value)) walkContext(v, k, names, domains, depth + 1);
}

/** Each name, its company-suffix stem, and the first word of a multi-word name when it is distinctive. */
function withVariants(raw: readonly string[]): string[] {
  return raw.flatMap((r) => {
    const name = r.trim().replace(/\s+/g, " ");
    const out = [name];
    const stem = COMPANY_SUFFIX.exec(name);
    if (stem) out.push(stem[1]!);
    const first = name.split(" ")[0]!;
    if (name.includes(" ") && first.length >= 4 && !GENERIC.has(first.toLowerCase())) out.push(first);
    return out;
  });
}

function dedupeNames(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of withVariants(raw)) {
    const key = squash(name);
    if (!keepName(name) || key.length < 4 || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.sort((a, b) => squash(b).length - squash(a).length);
}

/** Names Quiver's context gives: every string under a name-like key, the org slug and the positioning statement's subject. */
export function namesFromContext(context: Record<string, unknown>): string[] {
  const names: string[] = [];
  walkContext(context, "", names, new Set());
  const org = /^org_([a-z][a-z-]{3,60})$/.exec(String(context["orgId"] ?? context["org_id"] ?? ""));
  if (org) names.push(org[1]!);
  const lead = POSITIONING_NAME.exec(String(context["positioningStatement"] ?? "").slice(0, 400));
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
 * case-study source), with company-suffix stems and distinctive first words. Names under 4
 * characters, generic words and Quiver or Artemis are skipped.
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

interface NameMatcher {
  squashed: string;
  re: RegExp;
}

/** A name matched with separators between its letters and any letters or digits attached (relaywire2, myrelaywire, relay-wire). */
function nameMatcher(name: string): NameMatcher | null {
  const squashed = squash(name);
  if (squashed.length < 4) return null;
  const body = [...squashed].map(escapeRe).join(NAME_SEP);
  return { squashed, re: new RegExp(`${NAME_AFFIX}${body}${NAME_AFFIX}`, "giu") };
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
  const matchers = dedupeNames(input.names ?? []).map(nameMatcher).filter((m): m is NameMatcher => m !== null);
  const domains = input.domains ?? domainsFrom(input.config);
  // A secret cut short in an error still leaks its middle.
  const fragments = secrets.filter((s) => s.length >= 24).map((s) => s.slice(8, 20));
  const domainRes = domains.map((d) => new RegExp(`(?<![\\w.-])(?:[a-z0-9-]{1,63}\\.){0,8}${escapeRe(d)}(?![\\w-])`, "gi"));
  // The home folder and everything under it, in either separator style.
  const homeRe = home && home !== "/" ? new RegExp(`${escapeRe(home)}(?:[\\\\/][^\\s"'\`()<>:,;]{0,1024})?`, "g") : null;

  const names = (t: string): string => {
    const squashedText = squash(t);
    return matchers.reduce((s, m) => (squashedText.includes(m.squashed) ? s.replace(m.re, "[product]") : s), t);
  };

  const stages: Stage[] = [
    { rule: "pem block", apply: (t) => t.replace(PEM_BLOCK, "[redacted]").replace(PEM_OPEN, "[redacted]") },
    { rule: "secret", apply: (t) => fragments.reduce((s, f) => s.split(f).join("[redacted]"), String(logRedact(t))) },
    { rule: "auth header", apply: (t) => t.replace(HEADER, "$1$2[redacted]") },
    {
      rule: "cli flag",
      apply: (t) =>
        t
          .replace(CLI_FLAG, "$1$2$3[redacted]")
          .replace(MYSQL_COMMAND, (cmd) => cmd.replace(MYSQL_P_SPACED, "$1[redacted]").replace(MYSQL_P_ATTACHED, "$1[redacted]"))
          .replace(PGPASSWORD, "$1[redacted]"),
    },
    { rule: "secret parameter", apply: (t) => t.replace(URL_PARAM, "$1[redacted]") },
    {
      rule: "secret pair",
      apply: (t) => t.replace(ESCAPED_JSON_PAIR, '$1\\"[redacted]\\"').replace(JSON_PAIR, '$1"[redacted]"').replace(EQ_PAIR, "$1[redacted]").replace(COLON_PAIR, "$1[redacted]"),
    },
    { rule: "credential url", apply: (t) => t.replace(URL_CREDENTIALS, "$1[redacted]@") },
    { rule: "email", apply: (t) => t.replace(EMAIL, "[email]") },
    { rule: "quoted value", apply: (t) => replaceQuoted(t, "[value]") },
    { rule: "workspace host", apply: (t) => (host ? t.replace(new RegExp(escapeRe(host), "gi"), "[workspace]") : t).replace(QUIVER_SUBDOMAIN, "[workspace]") },
    { rule: "client domain", apply: (t) => domainRes.reduce((s, re) => s.replace(re, "[domain]"), t) },
    { rule: "internal host", apply: (t) => t.replace(INTERNAL_HOST, "[host]") },
    { rule: "ip address", apply: (t) => t.replace(IPV4, "[ip]").replace(IPV6_FULL, "[ip]").replace(IPV6_SHORT, "[ip]") },
    { rule: "phone", apply: (t) => t.replace(PHONE_KEY, "$1[phone]").replace(PHONE_US, "[phone]").replace(PHONE_INTL, (m) => (m.replace(/\D/g, "").length >= 8 ? "[phone]" : m)) },
    { rule: "home path", apply: (t) => (homeRe ? t.replace(homeRe, "[path]") : t) },
    { rule: "path", apply: (t) => t.replace(WINDOWS_HOME, "[path]").replace(WINDOWS_PATH, "[path]").replace(TILDE_PATH, "[path]").replace(POSIX_PATH, "[path]") },
    { rule: "name", apply: names },
    { rule: "long token", apply: (t) => t.replace(LONG_RUN, (run) => (looksLikeKey(run) ? "[redacted]" : run)).replace(LONG_HEX, "[redacted]") },
  ];
  const detectOnly: [string, (text: string) => boolean][] = [
    ["pem block", (t) => PEM_HEADER.test(t)],
    ["secret", (t) => secrets.some((s) => t.includes(s))],
    ["key pattern", (t) => SECRET_PATTERNS.some((re) => new RegExp(re.source, re.flags.replace("g", "")).test(t))],
    ["aws key", (t) => AWS_KEY.test(t)],
    ["jwt", (t) => JWT.test(t)],
  ];

  const redact = (text: string): string => stages.reduce((s, stage) => stage.apply(s), prepareText(text));
  const scan = (text: string): LeakHit | null => {
    const t = prepareText(text);
    const detected = detectOnly.find(([, test]) => test(t));
    if (detected) return { rule: detected[0] };
    const stage = stages.find((s) => s.apply(t) !== t);
    return stage ? { rule: stage.rule } : null;
  };
  return { redact, scan };
}
