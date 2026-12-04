// CRON_SECRET values that are not secrets: what a script writes when it meant to write a value.
// The cron route refuses them, and doctor fails them without printing them.
export const PLACEHOLDERS: ReadonlySet<string> = new Set(["undefined", "null", "none", '""', "''"]);

/** True for a value that is empty or a placeholder, not a secret. */
export function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "" || PLACEHOLDERS.has(trimmed.toLowerCase());
}
