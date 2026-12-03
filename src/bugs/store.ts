// Local dedupe for bug reports: the same fingerprint at most once per 7 days, and at most
// bugReports.maxPerDay reports a UTC day. Kept next to the run logs (runs/bug-reports.json) on
// hosts with a disk; in memory for the life of the process on serverless hosts.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ArtemisConfig } from "../config.ts";
import { hasDisk } from "../telemetry/index.ts";

export const DEDUPE_DAYS = 7;
const DAY_MS = 86_400_000;

export interface BugRecord {
  fingerprint: string;
  /** ISO time the report was filed, asked about or drafted. */
  at: string;
  outcome: string;
}

export interface BugStore {
  read(): BugRecord[];
  write(records: readonly BugRecord[]): void;
}

export type Admission = "ok" | "seen_recently" | "capped";

function isRecord(v: unknown): v is BugRecord {
  const r = v as Record<string, unknown> | null;
  return !!r && typeof r["fingerprint"] === "string" && typeof r["at"] === "string" && typeof r["outcome"] === "string";
}

export class FileBugStore implements BugStore {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  read(): BugRecord[] {
    if (!existsSync(this.path)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as { reports?: unknown };
      return Array.isArray(raw.reports) ? raw.reports.filter(isRecord) : [];
    } catch {
      return [];
    }
  }
  write(records: readonly BugRecord[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ reports: records }, null, 2)}\n`);
    renameSync(tmp, this.path);
  }
}

export class MemoryBugStore implements BugStore {
  private records: readonly BugRecord[] = [];
  read(): BugRecord[] {
    return [...this.records];
  }
  write(records: readonly BugRecord[]): void {
    this.records = [...records];
  }
}

const processStore = new MemoryBugStore();

/** The store for this config's host: a file in the logs folder, or this process's memory. */
export function defaultBugStore(config: ArtemisConfig): BugStore {
  return hasDisk(config.host) ? new FileBugStore(join(resolve(config.logs.dir), "bug-reports.json")) : processStore;
}

/** Whether a fingerprint may be reported now. */
export function admit(records: readonly BugRecord[], fingerprint: string, now: Date, maxPerDay: number): Admission {
  const since = now.getTime() - DEDUPE_DAYS * DAY_MS;
  if (records.some((r) => r.fingerprint === fingerprint && Date.parse(r.at) > since)) return "seen_recently";
  const today = now.toISOString().slice(0, 10);
  return records.filter((r) => r.at.slice(0, 10) === today).length >= maxPerDay ? "capped" : "ok";
}

/** A new list with the report added and records older than the dedupe window dropped. */
export function remember(records: readonly BugRecord[], entry: Omit<BugRecord, "at">, now: Date): BugRecord[] {
  const since = now.getTime() - DEDUPE_DAYS * DAY_MS;
  return [...records.filter((r) => Date.parse(r.at) > since), { ...entry, at: now.toISOString() }];
}
