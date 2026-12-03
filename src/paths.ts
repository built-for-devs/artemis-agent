// Locates the agent's own package root, whether running from src/ (TypeScript), dist/src/
// (built), or a bundle a host built from a client repo, and the folders it reads from: its
// own checkout, or a client repo that installs it as a dependency.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError } from "./errors.ts";

export const PACKAGE_NAME = "artemis-agent";
export const JOBS_DIR_ENV = "ARTEMIS_JOBS_DIR";

let cached: string | undefined;

function packageNameAt(dir: string): string | undefined {
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return undefined;
  try {
    return (JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name;
  } catch {
    return undefined;
  }
}

/** The nearest ancestor of `start` (or `start` itself) whose package.json is named artemis-agent. */
export function findPackageUp(start: string): string | undefined {
  let dir = start;
  for (;;) {
    if (packageNameAt(dir) === PACKAGE_NAME) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The installed package as Node resolves it from `cwd` (through the package's ./package.json export). */
export function resolveInstalledPackage(cwd: string): string | undefined {
  try {
    return dirname(createRequire(join(cwd, "package.json")).resolve(`${PACKAGE_NAME}/package.json`));
  } catch {
    return undefined;
  }
}

/**
 * The package root, looked up from `moduleDir` (where this code runs from). A host that
 * bundles a client repo's functions (Netlify with esbuild) moves this code into a bundle
 * with no artemis-agent package.json above it; then the installed package is resolved
 * from the working directory, and the working directory itself is the last resort.
 */
export function findPackageRoot(moduleDir: string, cwd: string): string {
  return findPackageUp(moduleDir) ?? resolveInstalledPackage(cwd) ?? cwd;
}

export function packageRoot(): string {
  cached ??= findPackageRoot(dirname(fileURLToPath(import.meta.url)), process.cwd());
  return cached;
}

/** True when this module was loaded from the compiled dist/ tree. */
export function isCompiled(): boolean {
  return fileURLToPath(import.meta.url).endsWith(".js");
}

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * True when the agent runs as a package installed in a client repo: its package root sits
 * inside a node_modules folder. Anywhere else it is the agent's own checkout, whatever the
 * working directory. A `file:` dependency is a symlink to a checkout, so it counts as one.
 */
export function runningAsDependency(root: string = packageRoot()): boolean {
  return realPath(root).split(sep).includes("node_modules");
}

export interface JobsDirOptions {
  /** `jobsDir` from the config. */
  configured?: string | undefined;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  root?: string;
  compiled?: boolean;
}

/**
 * Directory holding job files. In order: ARTEMIS_JOBS_DIR, the config's `jobsDir` (both
 * relative to the working directory), `./jobs` in a client repo, and in the agent's own
 * checkout dist/jobs (compiled .js) or jobs (TypeScript source).
 */
export function resolveJobsDir(opts: JobsDirOptions = {}): string {
  const cwd = opts.cwd ?? process.cwd();
  const fromEnv = (opts.env ?? process.env)[JOBS_DIR_ENV];
  if (fromEnv) return resolve(cwd, fromEnv);
  if (opts.configured) return resolve(cwd, opts.configured);
  const root = opts.root ?? packageRoot();
  if (runningAsDependency(root)) return resolve(cwd, "jobs");
  return (opts.compiled ?? isCompiled()) ? join(root, "dist", "jobs") : join(root, "jobs");
}

/** The default jobs directory, before any config is read. */
export function jobsDir(): string {
  return resolveJobsDir();
}

/** The CLI entry point of this package: what the `artemis` bin links to. */
export function cliPath(root: string = packageRoot()): string {
  return join(root, "dist", "src", "cli.js");
}

/**
 * The fixture workspace `eval` runs against: --fixtures when given, else the checkout's
 * fixtures/workspace. The package ships no fixtures, so a client repo must name its own.
 */
export function evalFixturesDir(given: string | undefined, root: string = packageRoot(), cwd: string = process.cwd()): string {
  if (given) return resolve(cwd, given);
  if (runningAsDependency(root)) {
    throw new ConfigError("artemis eval needs --fixtures <dir> in a client repo: the installed package ships no fixture workspace");
  }
  return join(root, "fixtures", "workspace");
}
