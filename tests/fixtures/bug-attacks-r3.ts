// Round 3 of the PR #11 security review: cases for the public redact and scan paths.
// Token-shaped strings are joined at runtime so GitHub's secret scanning does not block the
// push; none of them is a real credential.
import type { Attack } from "./bug-attacks.ts";

const j = (...parts: string[]) => parts.join("");

/** Extra context: a multi-word customer whose first word is distinctive. */
export const R3_CONTEXT_EXTRA = { customers: [{ customerName: "Globex Corporation" }, { customerName: "Soylent Green Industries" }] };

/** Text redacted in ask mode, where quoted content is replaced. */
export const R3_ATTACKS: Attack[] = [
  // Secret pairs: escaped JSON, and the new secret words.
  { id: "escaped json pair", input: 'body {\\"client_secret\\":\\"zz9\\",\\"ok\\":true}', leaks: ["zz9"] },
  { id: "pass=", input: "login pass=hunter2 rejected", leaks: ["hunter2"] },
  { id: "creds:", input: "creds: abc123 expired", leaks: ["abc123"] },
  { id: "PAT=", input: "using PAT=xyz789 for the repo", leaks: ["xyz789"] },
  { id: "private_key:", input: "private_key: k123", leaks: ["k123"] },
  // PEM blocks: the whole block, including lines that look like pairs.
  {
    id: "pem block",
    input: "key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAx\nProc-Type: 4,ENCRYPTED\n-----END RSA PRIVATE KEY-----\nafter",
    leaks: ["MIIEow", "Proc-Type", "ENCRYPTED"],
    keep: ["after"],
  },
  // Names with digits or affixes, split, spaced, hyphenated, zero-width and full-width.
  { id: "name + digit", input: "relaywire2 failed", leaks: ["relaywire"] },
  { id: "prefix + name", input: "myrelaywire failed", leaks: ["relaywire"] },
  { id: "name + suffix", input: "relaywireHQ failed", leaks: ["relaywire", "HQ"] },
  { id: "spaced name", input: "Relay wire failed", leaks: ["Relay wire"] },
  { id: "hyphenated name", input: "relay-wire failed", leaks: ["relay-wire"] },
  { id: "newline-split name", input: "Relay\nwire failed", leaks: ["Relay\nwire"] },
  { id: "zero-width name", input: "Relay​wire failed", leaks: ["Relay​wire", "wire failed"], keep: ["failed"] },
  { id: "full-width name", input: "ｒｅｌａｙｗｉｒｅ failed", leaks: ["ｒｅｌａｙｗｉｒｅ", "relaywire"] },
  { id: "customer first word", input: "Soylent order failed", leaks: ["Soylent"] },
  // Phones.
  { id: "phone no space", input: "call (415)555-0132 now", leaks: ["555-0132"] },
  { id: "phone after key", input: "phone: 4155550132", leaks: ["4155550132"] },
  { id: "phone international", input: "office +44 20 7946 0958 closed", leaks: ["7946 0958"] },
  // Tokens.
  { id: "slack xapp", input: `token ${j("xapp", "-1-A0123456789-1234567890123-", "abcdef0123")}`, leaks: ["A0123456789"] },
  { id: "sendgrid SG.", input: `key ${j("SG", ".", "abcdefghijklmnopqrstuv", ".", "wxyzABCDEFGHIJKLMNOPQRSTUV0123")}`, leaks: ["abcdefghijklmnopqrstuv"] },
  { id: "slack webhook", input: `post ${j("https://hooks.slack", ".com/services/", "T0001/B0002/", "XXXXsecretYYYY")} failed`, leaks: ["XXXXsecretYYYY", "T0001"] },
  { id: "slack webhook casing", input: `post ${j("HOOKS.SLACK", ".COM/SERVICES/", "T9/B9/", "abcSECRETdef")}`, leaks: ["abcSECRETdef"] },
  { id: "ya29 short", input: `bearer-less ${j("ya29", ".", "a0Af")} rejected`, leaks: ["a0Af"] },
  { id: "ya29 long", input: `token ${j("ya29", ".", "a0AfH6SMBx", "-long_tail.more")}`, leaks: ["a0AfH6SMBx"] },
  // Paths.
  { id: "~user path", input: "open ~jane/projects/acme/notes.md", leaks: ["jane", "acme"] },
  { id: "/root path", input: "open /root/jane-notes/x.md", leaks: ["jane-notes"] },
  // Quotes, for ask mode.
  { id: "smart double quotes", input: "said “please cancel” today", leaks: ["please cancel"] },
  { id: "smart single quotes", input: "said ‘please cancel’ today", leaks: ["please cancel"] },
  { id: "guillemets", input: "said «please cancel» today", leaks: ["please cancel"] },
  { id: "CJK brackets", input: "said 「please cancel」 today", leaks: ["please cancel"] },
  { id: "apostrophe inside quotes", input: "title 'it's broken for Initech' too long", leaks: ["broken for Initech"] },
  { id: "unbalanced quote", input: 'title "never closed secret text\nnext line', leaks: ["never closed secret text"], keep: ["next line"] },
  { id: "escaped quotes", input: 'msg \\"escaped value\\" end', leaks: ["escaped value"] },
  { id: "multi-line quote", input: 'note "line one\nline two" done', leaks: ["line one", "line two"], keep: ["done"] },
  // Common words survive.
  { id: "apostrophes in words kept", input: "it doesn't exist and can't be read", leaks: [], keep: ["doesn't exist and can't be read"] },
];

/** 16 KB inputs that made the earlier patterns backtrack. */
export const PATHOLOGICAL: Record<string, string> = {
  "a.a.a.": "a.".repeat(8192),
  "a-a-a-": "a-".repeat(8192),
  "1.2.3.": "1.".repeat(8192),
};
