// doctor's result lines: ok, WARN (worth fixing, jobs still run) or FAIL (a loaded job can't
// run until it is fixed). Only FAIL lines make doctor exit non-zero.

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
  service: string;
  name: string;
  level: CheckLevel;
  /** True only for an ok line; a WARN or FAIL is not ok. */
  ok: boolean;
  detail: string;
}

export type CheckSink = (service: string, name: string, level: CheckLevel, detail: string) => void;

export const LEGEND = "ok = fine · WARN = worth fixing, jobs still run · FAIL = a job can't run until you fix it";

const LABEL: Readonly<Record<CheckLevel, string>> = Object.freeze({ ok: "ok  ", warn: "WARN", fail: "FAIL" });

export function makeCheck(service: string, name: string, level: CheckLevel, detail: string): Check {
  return { service, name, level, ok: level === "ok", detail };
}

const MIN_SECRET_PIECE = 6;

/**
 * Removes every secret, and every piece of a secret split on whitespace (a key pasted with a
 * line break), from text doctor prints. Errors from fetch can echo a header value verbatim.
 */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  const pieces = new Set<string>();
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_PIECE) pieces.add(secret);
    for (const part of secret.split(/\s+/)) if (part.length >= MIN_SECRET_PIECE) pieces.add(part);
  }
  let out = text;
  for (const piece of [...pieces].sort((a, b) => b.length - a.length)) out = out.split(piece).join("[redacted]");
  return out;
}

export function formatChecks(checks: readonly Check[]): string {
  const lines = checks.map((c) => `${LABEL[c.level]} ${c.service.padEnd(10)} ${c.name}: ${c.detail}`);
  return [LEGEND, ...lines].join("\n");
}

/** 1 when any line is a FAIL, else 0. WARN lines never fail doctor. */
export function doctorExitCode(checks: readonly Check[]): number {
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}

/** Only the scheme, host and port of a URL: never its credentials, path or query. */
export function originOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).origin;
  } catch {
    return "(not a valid URL)";
  }
}

/** The values in OTEL_EXPORTER_OTLP_HEADERS (k=v,k2=v2), raw and URL-decoded, to scrub from output. */
export function otlpHeaderValues(env: NodeJS.ProcessEnv): string[] {
  const raw = env["OTEL_EXPORTER_OTLP_HEADERS"];
  if (!raw) return [];
  return raw.split(",").flatMap((pair) => {
    const value = pair.slice(pair.indexOf("=") + 1).trim();
    if (!pair.includes("=") || value === "") return [];
    let decoded = value;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      // keep the raw value
    }
    return decoded === value ? [value] : [value, decoded];
  });
}
