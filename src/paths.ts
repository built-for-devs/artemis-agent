// Locates the agent's own package root, whether running from src/ (TypeScript) or dist/src/ (built),
// and the folders it reads from: its own checkout, or a client repo that installs it as a dependency.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "artemis-agent";
export const JOBS_DIR_ENV = "ARTEMIS_JOBS_DIR";

let cached: string | undefined;

export function packageRoot(): string {
  if (cached) return cached;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (packageNameAt(dir) === PACKAGE_NAME) {
      cached = dir;
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      cached = process.cwd();
      return cached;
    }
    dir = parent;
  }
}

function packageNameAt(dir: string): string | undefined {
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return undefined;
  try {
    return (JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name;
  } catch {
    return undefined;
  }
}

/** True when this module was loaded from the compiled dist/ tree. */
export function isCompiled(): boolean {
  return fileURLToPath(import.meta.url).endsWith(".js");
}

function samePath(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/**
 * True when the working directory is a client repo that installs the agent as a package,
 * rather than the agent's own checkout. A checkout is the package root itself, or any
 * folder whose package.json is named artemis-agent.
 */
export function runningAsDependency(cwd: string = process.cwd(), root: string = packageRoot()): boolean {
  if (samePath(cwd, root)) return false;
  return packageNameAt(cwd) !== PACKAGE_NAME;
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
  if (runningAsDependency(cwd, root)) return resolve(cwd, "jobs");
  return (opts.compiled ?? isCompiled()) ? join(root, "dist", "jobs") : join(root, "jobs");
}

/** The default jobs directory, before any config is read. */
export function jobsDir(): string {
  return resolveJobsDir();
}
