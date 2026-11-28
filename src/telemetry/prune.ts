// Deletes run logs older than the retention window (30 days by default).
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export function pruneRuns(dir: string, retentionDays: number, now: Date): string[] {
  if (!existsSync(dir)) return [];
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  const removed: string[] = [];
  for (const job of readdirSync(dir)) {
    const jobDir = join(dir, job);
    if (!statSync(jobDir).isDirectory()) continue;
    for (const file of readdirSync(jobDir)) {
      const path = join(jobDir, file);
      if (file.endsWith(".jsonl") && statSync(path).mtimeMs < cutoff) {
        rmSync(path);
        removed.push(path);
      }
    }
  }
  return removed;
}
