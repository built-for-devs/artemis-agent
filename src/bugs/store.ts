// Local dedupe for bug reports: the same fingerprint at most once per 7 days, and at most
// bugReports.maxPerDay reports a UTC day. Kept next to the run logs (runs/bug-reports.json) on
// hosts with a disk, under a lock file and written atomically, so two processes cannot both
// send the same report. On serverless hosts it is in memory for one invocation: there, Quiver's
// own fingerprint dedupe and global cap are what hold.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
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
  /** The ask decision raised for it, so later runs that hit the same bug can link to it. */
  decisionId?: string;
  /** Keys (see jobKey) of the jobs that decision counts. */
  jobs?: string[];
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

/** True while a process with this id is running (EPERM still means it exists). */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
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
    const { fd, token } = this.lock();
    const lockPath = `${this.path}.lock`;
    try {
      this.write(fn(this.read()));
    } finally {
      closeSync(fd);
      // Release only our own lock.
      if (readOrNull(lockPath) === token) unlinkSync(lockPath);
    }
  }

  /** Takes the lock; its content is "<pid>:<random>", so a steal can tell one holder from the next. */
  private lock(): { fd: number; token: string } {
    const lockPath = `${this.path}.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
    const until = Date.now() + this.lockWaitMs;
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx");
        writeSync(fd, token);
        return { fd, token };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      if (this.stealStale(lockPath)) continue;
      if (Date.now() >= until) throw new Error(`bug report store is locked: ${lockPath}`);
      pause(20);
    }
  }

  /**
   * Removes a lock left by a process that died: older than the stale window, its holder no
   * longer running, and unchanged between the check and the removal. The removal is a rename,
   * so of two processes stealing at once only one moves the lock; if what it moved is not the
   * lock it checked (a new holder took it in between), it puts it back. True when the lock is gone.
   */
  private stealStale(lockPath: string): boolean {
    let checked: string | null;
    try {
      if (Date.now() - statSync(lockPath).mtimeMs <= LOCK_STALE_MS) return false;
      checked = readOrNull(lockPath);
    } catch {
      return true; // Released between the open and the stat.
    }
    if (checked === null) return true;
    if (processAlive(Number.parseInt(checked.split(":")[0] ?? "", 10))) return false;
    const moved = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(lockPath, moved);
    } catch {
      return true; // Someone else moved or released it first.
    }
    if (readOrNull(moved) !== checked) {
      // A new holder took the lock between the check and the rename: give it back.
      try {
        linkSync(moved, lockPath);
      } catch {
        // The lock path is taken again; that holder wins.
      }
    }
    unlinkSync(moved);
    return true;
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

/** A "sending" reservation older than this was left by a process that ended mid-send. */
export const SENDING_STALE_MS = 3_600_000;

/** True for a record still in force: inside the dedupe window, and not a stale reservation. */
function live(r: BugRecord, now: Date): boolean {
  const at = Date.parse(r.at);
  if (r.outcome === "sending" && now.getTime() - at > SENDING_STALE_MS) return false;
  return at > now.getTime() - DEDUPE_DAYS * DAY_MS;
}

/** Whether a fingerprint may be reported now. */
export function admit(records: readonly BugRecord[], fingerprint: string, now: Date, maxPerDay: number): Admission {
  const current = records.filter((r) => live(r, now));
  if (current.some((r) => r.fingerprint === fingerprint)) return "seen_recently";
  const today = now.toISOString().slice(0, 10);
  // Joining a decision another run raised sent no report, so it takes no daily slot.
  return current.filter((r) => r.at.slice(0, 10) === today && r.outcome !== "linked").length >= maxPerDay ? "capped" : "ok";
}

/** A new list with the report added, and records out of the dedupe window or stale reservations dropped. */
export function remember(records: readonly BugRecord[], entry: Omit<BugRecord, "at">, now: Date): BugRecord[] {
  return [...records.filter((r) => live(r, now)), { ...entry, at: now.toISOString() }];
}

/** Drops a reservation whose send never finished. */
export function release(store: BugStore, fingerprint: string): void {
  store.update((records) => records.filter((r) => !(r.fingerprint === fingerprint && r.outcome === "sending")));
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

/** Records how a reserved report ended, the decision it raised and the jobs that decision counts. */
export function settle(store: BugStore, fingerprint: string, outcome: string, decisionId?: string, jobs?: readonly string[]): void {
  store.update((records) =>
    records.map((r) =>
      r.fingerprint === fingerprint && r.outcome === "sending"
        ? { ...r, outcome, ...(decisionId ? { decisionId } : {}), ...(jobs || r.jobs ? { jobs: [...new Set([...(r.jobs ?? []), ...(jobs ?? [])])] } : {}) }
        : r,
    ),
  );
}

/** The job keys stored for a fingerprint's decision. */
export function jobsFor(records: readonly BugRecord[], fingerprint: string): string[] {
  return [...new Set(records.filter((r) => r.fingerprint === fingerprint).flatMap((r) => r.jobs ?? []))];
}

/** Adds a job key to the newest record of a fingerprint (setting its decision if it had none). */
export function addJob(store: BugStore, fingerprint: string, decisionId: string, key: string): void {
  store.update((records) => {
    const i = records.map((r) => r.fingerprint).lastIndexOf(fingerprint);
    if (i < 0) return records;
    const r = records[i]!;
    const updated: BugRecord = { ...r, decisionId: r.decisionId ?? decisionId, jobs: [...new Set([...(r.jobs ?? []), key])] };
    return [...records.slice(0, i), updated, ...records.slice(i + 1)];
  });
}

/** The decision a recent report of this fingerprint raised, if any. */
export function decisionFor(records: readonly BugRecord[], fingerprint: string): string | undefined {
  return [...records].reverse().find((r) => r.fingerprint === fingerprint && r.decisionId)?.decisionId;
}
