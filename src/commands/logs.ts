// `artemis logs <run_id> [--follow]`: prints a run log from the local runs/ folder.
import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { SAFE_SEGMENT } from "../telemetry/index.ts";

export function findRunLog(dir: string, runId: string): string | null {
  if (!SAFE_SEGMENT.test(runId) || !existsSync(dir)) return null;
  for (const job of readdirSync(dir)) {
    const path = join(dir, job, `${runId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

/** One readable line per JSON record. */
export function formatLine(line: string): string {
  try {
    const r = JSON.parse(line) as Record<string, unknown>;
    const { ts, level, event, run_id: _r, job: _j, ...rest } = r;
    const detail = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : "";
    return `${String(ts)} ${String(level).padEnd(5)} ${String(event)}${detail.length > 400 ? `${detail.slice(0, 400)}…` : detail}`;
  } catch {
    return line;
  }
}

export function printLog(path: string, write: (s: string) => void): number {
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n").filter(Boolean)) write(formatLine(line));
  return statSync(path).size;
}

/** Tails a running job's log; stops when the run's root span is written or the signal aborts. */
export function followLog(path: string, write: (s: string) => void, signal?: AbortSignal): Promise<void> {
  let offset = printLog(path, write);
  return new Promise((resolve) => {
    const watcher = watch(path, () => {
      const buf = readFileSync(path);
      const chunk = buf.subarray(offset).toString("utf8");
      offset = buf.length;
      for (const line of chunk.split("\n").filter(Boolean)) {
        write(formatLine(line));
        if (/"event":"span"/.test(line) && /"name":"job /.test(line)) {
          watcher.close();
          resolve();
        }
      }
    });
    signal?.addEventListener("abort", () => {
      watcher.close();
      resolve();
    });
  });
}
