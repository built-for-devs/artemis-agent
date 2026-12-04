// Strips credentials from repo text before the model sees it. Repo text goes to the model
// provider, so a key committed in a README or a patch must not travel with it. Narrower than
// the bug-report redactor on purpose: names, emails, paths and hostnames stay, because they
// are the product facts the read tools exist to find. Every pattern is bounded, and PEM
// blocks are found with a linear scan, so a crafted file can't make redaction slow.
import { secretsOf, type ArtemisConfig } from "../config.ts";
import { SECRET_PATTERNS } from "../gateway/redact.ts";

export const REDACTED = "[redacted]";

/** Credential shapes beyond the gateway's key patterns. */
const EXTRA_PATTERNS: readonly RegExp[] = [
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  // JSON web tokens.
  /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}/g,
  // npm, PyPI and GitLab tokens.
  /\bnpm_[A-Za-z0-9]{30,64}\b/g,
  /\bpypi-[A-Za-z0-9_-]{40,256}/g,
  /\bglpat-[A-Za-z0-9_-]{20,256}/g,
];

/** user:password@ in a URL; the scheme and host stay. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:"'<>]{1,256}:[^\s/@"'<>]{1,256}@/gi;

/** Authorization: token|Bearer|Basic <value>, quoted or not. */
const AUTH_HEADER = /\b(authorization["']?[ \t]{0,4}[:=][ \t]{0,4}["']?)(?:token|bearer|basic)[ \t]{1,4}[^\s"'`,;]{4,512}/gi;

/** A secret-looking setting name: API_KEY, export PASSWORD, "apiKey", aws_secret_access_key, db.password. */
const SECRET_WORD = "(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|private[_-]?key|access[_-]?key|credentials?)";

/**
 * NAME=value or NAME: value, the name optionally quoted. The name has no word character before
 * it and any letters, digits, "_", "." or "-" around the secret word, in any case.
 */
const ENV_SECRET = new RegExp(
  `(?<![A-Za-z0-9_])(["']?)([A-Za-z0-9_.-]{0,64}?${SECRET_WORD}[A-Za-z0-9_.-]{0,64})\\1([ \\t]{0,4}[=:][ \\t]{0,4})("[^"\\n]{4,512}"|'[^'\\n]{4,512}'|[^\\s"'\`,;]{4,512})`,
  "gi",
);

/** Values that are a type, a placeholder or a reference, not a secret: left alone. */
const NOT_A_VALUE = /^["']?(?:string|number|boolean|null|undefined|true|false|required|optional|none|<.*|\$\{[^}]*\}|\$[A-Z_][A-Z0-9_]*|process\.env\.[A-Za-z0-9_]+|env\(.*\)|\[redacted\])["']?$/i;

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";
const PEM_BEGIN_HEADER = /-----BEGIN [A-Z0-9 ]{1,60}-----/y;
const PEM_END_HEADER = /-----END [A-Z0-9 ]{1,60}-----/y;

/**
 * Replaces each PEM block (BEGIN header to END header) with REDACTED; a block with no END runs to
 * the end of the text. Linear: each indexOf starts after the last match, and once no END line is
 * left the rest of the text goes in one step.
 */
export function redactPem(text: string): { text: string; count: number } {
  let out = "";
  let pos = 0;
  let count = 0;
  for (;;) {
    const begin = text.indexOf(PEM_BEGIN, pos);
    if (begin < 0) break;
    PEM_BEGIN_HEADER.lastIndex = begin;
    if (!PEM_BEGIN_HEADER.test(text)) {
      out += text.slice(pos, begin + 1);
      pos = begin + 1;
      continue;
    }
    out += text.slice(pos, begin) + REDACTED;
    count += 1;
    let end = text.indexOf(PEM_END, PEM_BEGIN_HEADER.lastIndex);
    let after = -1;
    while (end >= 0) {
      PEM_END_HEADER.lastIndex = end;
      if (PEM_END_HEADER.test(text)) {
        after = PEM_END_HEADER.lastIndex;
        break;
      }
      end = text.indexOf(PEM_END, end + 1);
    }
    if (after < 0) return { text: out, count };
    pos = after;
  }
  return { text: out + text.slice(pos), count };
}

export type RepoRedact = (text: string) => { text: string; count: number };

/** A redactor for repo text: the config's own secrets, key shapes, PEM blocks, URL credentials, auth headers and secret-named settings. */
export function createRepoRedactor(config: ArtemisConfig): RepoRedact {
  const exact = [...new Set(secretsOf(config))].sort((a, b) => b.length - a.length);
  return (input) => {
    const pem = redactPem(input);
    let count = pem.count;
    let text = pem.text;
    for (const secret of exact) {
      const parts = text.split(secret);
      count += parts.length - 1;
      text = parts.join(REDACTED);
    }
    for (const re of [...SECRET_PATTERNS, ...EXTRA_PATTERNS]) {
      text = text.replace(re, () => {
        count += 1;
        return REDACTED;
      });
    }
    text = text.replace(URL_CREDENTIALS, (_m, scheme: string) => {
      count += 1;
      return `${scheme}${REDACTED}@`;
    });
    text = text.replace(AUTH_HEADER, (_m, head: string) => {
      count += 1;
      return `${head}${REDACTED}`;
    });
    text = text.replace(ENV_SECRET, (m, quote: string, name: string, sep: string, value: string) => {
      if (NOT_A_VALUE.test(value) || value.includes(REDACTED)) return m;
      count += 1;
      return `${quote}${name}${quote}${sep}${REDACTED}`;
    });
    return { text, count };
  };
}
