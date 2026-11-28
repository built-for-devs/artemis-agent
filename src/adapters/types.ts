// Per-connector ceilings that carry-out enforces so a burst of yeses spreads out
// instead of tripping a provider ban.

export interface ConnectorLimit {
  connector: "linkedin" | "x" | "email" | "github";
  /** Outbound actions allowed per window. */
  max: number;
  windowMinutes: number;
  /** What one action is ("post", "send", "pull request"). */
  unit: string;
  /** The provider's documented limit, quoted, and where it is documented. */
  documented: string;
  docUrl: string;
}
