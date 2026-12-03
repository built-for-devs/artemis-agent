// Attack strings from the PR #11 security review. Each input must come out of the bug-report
// redactor without any of its `leaks`. `keep` lists text that must survive (no over-redaction).
import type { ArtemisConfigInput } from "../../src/config.ts";

/**
 * A Stripe-shaped key built at runtime: a literal one in the source would trip GitHub's secret
 * scanning, which is the point of the shape. These are not real keys.
 */
export function stripeShaped(kind: "sk" | "rk" | "pk", mode: "live" | "test", body: string): string {
  return [kind, mode, body].join("_");
}

export interface Attack {
  id: string;
  input: string;
  leaks: string[];
  keep?: string[];
}

/** The client the attacks are about: its config and its Quiver context. */
export const ATTACK_CONFIG: Partial<ArtemisConfigInput> = {
  quiver: { url: "https://acme-co.quivergtm.dev/api/mcp", key: "qk_agent_secret_123" },
  watch: { repos: ["acmecorp/rocketship-site", "acmecorp/agent", "acmecorp/web-app"] },
  connectors: { emailFrom: "news@rocketship.dev" },
};

export const ATTACK_CONTEXT: Record<string, unknown> = {
  orgId: "org_relaywire",
  positioningStatement: "Relaywire is the webhook delivery layer for platform teams.",
  productCategory: "Webhook infrastructure",
  website: "https://relaywire.io",
  competitiveLandscape: [{ name: "Hookstack", notes: "Retries as a service." }, { name: "Pipewell" }],
  proofPoints: [{ claim: "99.99% delivery", source: "Northwind Traders case study" }],
  customers: [{ customerName: "Globex Corporation" }],
};

export const ATTACKS: Attack[] = [
  // Stripe-shaped keys.
  { id: "stripe sk_live", input: `charge failed with ${stripeShaped("sk", "live", "51HxAbCdEfGhIjKlMnOpQrSt")}`, leaks: ["51HxAbCdEfGhIjKlMnOpQrSt"] },
  { id: "stripe rk_test", input: `key ${stripeShaped("rk", "test", "4eC39HqLyjWDarjtT1zdp7dc")} rejected`, leaks: ["4eC39HqLyjWDarjtT1zdp7dc"] },
  { id: "stripe pk_live", input: `${stripeShaped("pk", "live", "TYooMQauvdEDq54NiTphI7jx")} is public but still a key`, leaks: ["TYooMQauvdEDq54NiTphI7jx"] },
  // Secret URL parameters, by any key name that looks secret.
  { id: "url client_secret", input: "GET https://api.example.com/cb?client_secret=s3cr3tvalue&x=1", leaks: ["s3cr3tvalue"] },
  { id: "url refresh_token", input: "POST /oauth?refresh_token=rt-abc123&grant=1", leaks: ["rt-abc123"] },
  { id: "url id_token", input: "callback?id_token=idt.value.here", leaks: ["idt.value.here"] },
  { id: "url access_key", input: "s3?access_key=AK1234&b=2", leaks: ["AK1234"] },
  { id: "url api-key", input: "/v1/x?api-key=k-777", leaks: ["k-777"] },
  { id: "url X-Amz-Signature", input: "https://bucket.s3.amazonaws.com/f?X-Amz-Signature=deadbeef1234&X-Amz-Date=1", leaks: ["deadbeef1234"] },
  { id: "url session_id", input: "/app?session_id=sess9876", leaks: ["sess9876"] },
  // KEY=value and key: value pairs of any length.
  { id: "env OPENAI_API_KEY", input: "env has OPENAI_API_KEY=abcd1234 set", leaks: ["abcd1234"] },
  { id: "password: x", input: "login failed, password: x", leaks: ["password: x"] },
  { id: "json client_secret", input: 'body {"client_secret":"zz9","ok":true}', leaks: ["zz9"] },
  { id: "yaml token", input: "config token: t0k", leaks: ["t0k"] },
  // Header lines.
  { id: "x-api-key header", input: "x-api-key: abc123xyz", leaks: ["abc123xyz"] },
  { id: "Cookie header", input: "Cookie: sid=abc123; theme=dark", leaks: ["abc123", "theme=dark"] },
  { id: "Set-Cookie header", input: "Set-Cookie: session=xyz789; HttpOnly", leaks: ["xyz789"] },
  { id: "Authorization every token", input: "Authorization: Basic dXNlcjpwYXNz extra-token-2", leaks: ["dXNlcjpwYXNz", "extra-token-2"] },
  // Long base64 and hex of 24 or more characters; ordinary words and slugs stay.
  { id: "base64 24", input: "blob dGhpcyBpcyBhIHNlY3JldA== end", leaks: ["dGhpcyBpcyBhIHNlY3JldA"] },
  { id: "hex 24", input: "id a1b2c3d4e5f6a7b8c9d0e1f2 end", leaks: ["a1b2c3d4e5f6a7b8c9d0e1f2"] },
  {
    id: "words and slugs kept",
    input: "Cannot read properties of undefined in carryout-rerun-some-decision-slug while internationalization ran",
    leaks: [],
    keep: ["Cannot read properties of undefined", "carryout-rerun-some-decision-slug", "internationalization"],
  },
  // Client identifiers from context: product, competitors, case-study sources, customers.
  { id: "product name", input: "Relaywire workspace row missing", leaks: ["Relaywire"] },
  { id: "competitor name", input: "compare against Hookstack and Pipewell failed", leaks: ["Hookstack", "Pipewell"] },
  { id: "case-study source", input: "proof from Northwind Traders case study is stale", leaks: ["Northwind"] },
  { id: "customer name", input: "Globex Corporation churned", leaks: ["Globex"] },
  // Client domains and subdomains, internal hosts, IPs, phones, server paths.
  { id: "client domain", input: "fetch https://status.relaywire.io/api failed, also api.rocketship.dev", leaks: ["relaywire.io", "rocketship.dev"] },
  { id: "internal hosts", input: "connect db1.corp.acme.net, cache.internal and printer.local", leaks: ["db1.corp", "cache.internal", "printer.local"] },
  { id: "ipv4", input: "ECONNREFUSED 10.1.2.3:5432", leaks: ["10.1.2.3"], keep: ["[ip]:5432"] },
  { id: "ipv6 loopback", input: "listen ::1 port 3000 and std::string stays", leaks: ["::1"], keep: ["std::string"] },
  { id: "ipv6", input: "bound fe80::1ff:fe23:4567:890a and 2001:db8::1", leaks: ["fe80::1ff", "2001:db8::1"] },
  { id: "phone", input: "call +1 (415) 555-0132 or 415-555-0132", leaks: ["555-0132"] },
  { id: "srv path", input: "ENOENT /srv/acme/data/file.json", leaks: ["/srv/acme"] },
  { id: "windows home with space", input: "open C:\\Users\\Jane Doe\\x failed", leaks: ["Jane", "Doe"] },
  // Echoed user content.
  { id: "single quoted", input: "title 'Acme Q3 launch plan' is too long", leaks: ["Q3 launch plan"] },
  { id: "double quoted", input: 'customer said "please cancel my account" today', leaks: ["please cancel"] },
  { id: "backticks", input: "unknown audience `vp-of-marketing-at-initech`", leaks: ["initech"] },
  // Generic repo names in config are not names to strip.
  { id: "generic repo names kept", input: "the agent crashed in the web-app build", leaks: [], keep: ["the agent crashed", "web-app"] },
];
