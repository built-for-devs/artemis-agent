// In-process scheduler for Railway (a persistent Node process with no function limits).
// Ticks once a minute, runs due entries one at a time, never overlapping.
import type { ArtemisConfig } from "../../config.ts";
import type { JobDefinition } from "../../job.ts";
import { isDue } from "../../triggers/schedule.ts";
import { scheduledEntries, type ScheduledEntry } from "../plan.ts";

export function dueEntries(config: ArtemisConfig, jobs: Iterable<JobDefinition>, at: Date): ScheduledEntry[] {
  return scheduledEntries(config, jobs).filter((e) => isDue(e.schedule, at, config.timezone));
}

export class SerialQueue {
  private chain: Promise<void> = Promise.resolve();
  private readonly pending = new Set<string>();

  /** Adds a task unless one with the same key is already waiting or running. */
  push(key: string, task: () => Promise<unknown>, onError: (err: unknown) => void): boolean {
    if (this.pending.has(key)) return false;
    this.pending.add(key);
    this.chain = this.chain
      .then(task)
      .catch(onError)
      .finally(() => {
        this.pending.delete(key);
      }) as Promise<void>;
    return true;
  }

  idle(): Promise<void> {
    return this.chain;
  }
}
