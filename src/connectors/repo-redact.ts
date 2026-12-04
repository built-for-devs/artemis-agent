// Strips credentials from repo text before the model sees it. Repo text goes to the model
// provider, so a key committed in a README or a patch must not travel with it. Narrower than
// the bug-report redactor on purpose: names, emails, paths and hostnames stay, because they
// are the product facts the read tools exist to find.
import { secretsOf, type ArtemisConfig } from "../config.ts";
import { SECRET_PATTERNS } from "../gateway/redact.ts";

export const REDACTED = "[redacted]";

/** Credential shapes beyond the gateway's key patterns. Every repetition is bounded. */
const EXTRA_PATTERNS: readonly RegExp[] = [
  // PEM blocks: private keys and certificates.
  /-----BEGIN [A-Z0-9 ]{1,60}-----[\s\S]{0,20000}?-----END [A-Z0-9 ]{1,60}-----/g,
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  // JSON web tokens.
  /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}/g,
  // npm and PyPI tokens.
  /\bnpm_[A-Za-z0-9]{30,64}\b/g,
  /\bpypi-[A-Za-z0-9_-]{40,256}/g,
];

/** user:password@ in a URL; the scheme and host stay. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:"'<>]{1,256}:[^\s/@"'<>]{1,256}@/gi;

/** NAME=value or NAME: value where NAME is an uppercase env-style secret name (API_KEY, DB_PASSWORD, ...). */
const ENV_SECRET = /\b([A-Z][A-Z0-9_]{0,64}(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)[A-Z0-9_]{0,64}[ \t]{0,4}[=:][ \t]{0,4})("[^"\n]{4,512}"|'[^'\n]{4,512}'|[^\s"'`,;]{4,512})/g;

export type RepoRedact = (text: string) => { text: string; count: number };

/** A redactor for repo text: the config's own secrets, key shapes, PEM blocks, URL credentials and env-style secret values. */
export function createRepoRedactor(config: ArtemisConfig): RepoRedact {
  const exact = [...new Set(secretsOf(config))].sort((a, b) => b.length - a.length);
  return (input) => {
    let count = 0;
    let text = input;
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
    text = text.replace(ENV_SECRET, (m, name: string, value: string) => {
      if (value.includes(REDACTED)) return m;
      count += 1;
      return `${name}${REDACTED}`;
    });
    return { text, count };
  };
}
