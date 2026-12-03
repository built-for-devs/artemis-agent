// Local dedupe for bug reports: the same fingerprint at most once per 7 days, and at most
// bugReports.maxPerDay reports a UTC day. Kept next to the run logs (runs/bug-reports.json) on
// hosts with a disk, under a lock file and written atomically, so two processes cannot both
// send the same report. On serverless hosts it is in memory for one invocation: there, Quiver's
// own fingerprint dedupe and global cap are what hold.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ArtemisConfig } from "../config.ts";
import { hasDisk } from "../telemetry/index.ts";

export const DEDUPE_DAYS = 7;
const DAY_MS = 86_400_000;
const LOCK_WAIT_MS = 2_000;
/** A lock older than this was left by a process that died holding it. */
const LOCK_STALE_MS = 30_000;

export interface BugRecord {
  fingerprint: string;
  /** ISO time the report was reserved, filed, asked about or drafted. */
  at: string;
  outcome: string;
}

export interface BugStore {
  read(): BugRecord[];
  write(records: readonly BugRecord[]): void;
  /** Reads, applies fn and writes, as one step no other process can interleave with. */
  update(fn: (records: readonly BugRecord[]) => readonly BugRecord[]): void;
}

export type Admission = "ok" | "seen_recently" | "capped";

function isRecord(v: unknown): v is BugRecord {
  const r = v as Record<string, unknown> | null;
  return !!r && typeof r["fingerprint"] === "string" && typeof r["at"] === "string" && typeof r["outcome"] === "string";
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class FileBugStore implements BugStore {
  readonly path: string;
  private readonly lockWaitMs: number;

  constructor(path: string, opts: { lockWaitMs?: number } = {}) {
    this.path = path;
    this.lockWaitMs = opts.lockWaitMs ?? LOCK_WAIT_MS;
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

  /** Writes to a temporary file and renames it over the store, so a reader never sees half a file. */
  write(records: readonly BugRecord[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ reports: records }, null, 2)}\n`);
    renameSync(tmp, this.path);
  }

  update(fn: (records: readonly BugRecord[]) => readonly BugRecord[]): void {
    const lock = this.lock();
    try {
      this.write(fn(this.read()));
    } finally {
      closeSync(lock);
      unlinkSync(`${this.path}.lock`);
    }
  }

  private lock(): number {
    const lockPath = `${this.path}.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    const until = Date.now() + this.lockWaitMs;
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx");
        writeSync(fd, String(process.pid));
        return fd;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue; // Released between the open and the stat.
      }
      if (Date.now() >= until) throw new Error(`bug report store is locked: ${lockPath}`);
      pause(20);
    }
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
  update(fn: (records: readonly BugRecord[]) => readonly BugRecord[]): void {
    this.records = [...fn(this.records)];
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

/**
 * Admits and reserves a fingerprint in one locked step (outcome "sending"), so a second process
 * sees it before the first has finished sending.
 */
export function reserve(store: BugStore, fingerprint: string, now: Date, maxPerDay: number): Admission {
  let gate: Admission = "ok";
  store.update((records) => {
    gate = admit(records, fingerprint, now, maxPerDay);
    return gate === "ok" ? remember(records, { fingerprint, outcome: "sending" }, now) : records;
  });
  return gate;
}

/** Records how a reserved report ended. */
export function settle(store: BugStore, fingerprint: string, outcome: string): void {
  store.update((records) => records.map((r) => (r.fingerprint === fingerprint && r.outcome === "sending" ? { ...r, outcome } : r)));
}
