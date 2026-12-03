// Job and config files in a client repo are TypeScript, loaded by Node's built-in type
// stripping (on by default from Node.js 22.18.0). This names the problem before an import
// fails with Node's own unknown-extension error.
import { ConfigError } from "./errors.ts";

export const TYPE_STRIPPING_NODE = "22.18.0";

const TS_FILE = /\.m?ts$/;

/** Node's type-stripping mode: "strip" or "transform" when on, false or undefined when off. */
export function typeStrippingEnabled(features: { typescript?: unknown } = process.features as { typescript?: unknown }): boolean {
  return features.typescript === "strip" || features.typescript === "transform";
}

/**
 * Throws when `path` is TypeScript, the agent runs as compiled JavaScript, and this Node
 * cannot strip types. Source runs (vitest, `node src/cli.ts`) already load TypeScript.
 */
export function assertCanImport(path: string, opts: { compiled: boolean; features?: { typescript?: unknown }; nodeVersion?: string }): void {
  if (!opts.compiled || !TS_FILE.test(path)) return;
  if (typeStrippingEnabled(opts.features)) return;
  const version = opts.nodeVersion ?? process.versions.node;
  throw new ConfigError(
    `${path} is TypeScript, and Node.js ${version} does not strip types. Use Node.js ${TYPE_STRIPPING_NODE} or later, or set NODE_OPTIONS=--experimental-strip-types.`,
  );
}

type EmitWarning = typeof process.emitWarning;

/** True for Node's "Type Stripping is an experimental feature" warning, and nothing else. */
export function isTypeStrippingWarning(warning: unknown, typeOrOptions: unknown): boolean {
  const message = typeof warning === "string" ? warning : warning instanceof Error ? warning.message : "";
  const type =
    typeof typeOrOptions === "string"
      ? typeOrOptions
      : ((typeOrOptions as { type?: string } | undefined)?.type ?? (warning instanceof Error ? warning.name : undefined));
  return type === "ExperimentalWarning" && /^Type Stripping is an experimental feature/.test(message);
}

const quieted = new WeakSet<object>();

/**
 * Drops Node's one-time "Type Stripping is an experimental feature" warning before a
 * TypeScript job or config file is imported, so it does not land in every run log. Every
 * other warning, experimental or not, still reaches stderr. Node emits it through
 * process.emitWarning (lib/internal/util.js emitExperimentalWarning).
 */
export function quietTypeStrippingWarning(path: string, proc: { emitWarning: EmitWarning } = process): void {
  if (!TS_FILE.test(path) || quieted.has(proc)) return;
  quieted.add(proc);
  const original = proc.emitWarning.bind(proc) as (...args: unknown[]) => void;
  proc.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    if (isTypeStrippingWarning(warning, rest[0])) return;
    original(warning, ...rest);
  }) as EmitWarning;
}
