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
    `${path} is TypeScript, and Node.js ${version} does not strip types. Use Node.js ${TYPE_STRIPPING_NODE} or later, or run with --experimental-strip-types.`,
  );
}
