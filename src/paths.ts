// Locates the agent's own package root, whether running from src/ (TypeScript) or dist/src/ (built).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | undefined;

export function packageRoot(): string {
  if (cached) return cached;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      const name = (JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name;
      if (name === "artemis-agent") {
        cached = dir;
        return dir;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      cached = process.cwd();
      return cached;
    }
    dir = parent;
  }
}

/** True when this module was loaded from the compiled dist/ tree. */
export function isCompiled(): boolean {
  return fileURLToPath(import.meta.url).endsWith(".js");
}

/** Directory holding job files: dist/jobs (compiled .js) or jobs (TypeScript source). */
export function jobsDir(): string {
  return isCompiled() ? join(packageRoot(), "dist", "jobs") : join(packageRoot(), "jobs");
}
