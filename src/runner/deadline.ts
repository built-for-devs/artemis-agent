// One deadline per run. It is counted from when the invocation started (setup included), and is
// the earlier of the job's own timeout and the host's function limit less a reserve, so a run on
// Vercel or Netlify ends itself before the platform kills the function.
import { HostDeadlineError } from "../errors.ts";
import { HOST_RESERVE_SEC, type HostLimit } from "../hosts/function-limit.ts";
import { stepLabel } from "./failure.ts";

export { HostDeadlineError };

/** The step a model call's purpose belongs to (the names stepLabel knows). */
const PURPOSE_STEPS: Readonly<Record<string, string>> = Object.freeze({ "agent-loop": "agent", score: "score", review: "review" });

export interface RunDeadlineOptions {
  /** Epoch ms the run started. */
  startedAt: number;
  /** Epoch ms the host's invocation started, when it started before the run (a job run inside carry-out). Defaults to startedAt. */
  invocationStartedAt?: number;
  timeoutSec: number;
  /** The host's function limit; omitted where nothing stops the function. */
  host?: HostLimit;
  now: () => number;
}

export class RunDeadline {
  /** Epoch ms the run must stop its work by. */
  readonly at: number;
  /** The host's limit, not the job's timeout, is what sets `at`. */
  readonly hostBound: boolean;
  private readonly timeoutSec: number;
  private readonly host: HostLimit | undefined;
  private readonly now: () => number;

  constructor(opts: RunDeadlineOptions) {
    const jobAt = opts.startedAt + opts.timeoutSec * 1000;
    const hostAt = opts.host ? (opts.invocationStartedAt ?? opts.startedAt) + (opts.host.sec - HOST_RESERVE_SEC) * 1000 : Number.POSITIVE_INFINITY;
    this.at = Math.min(jobAt, hostAt);
    this.hostBound = hostAt < jobAt;
    this.timeoutSec = opts.timeoutSec;
    this.host = opts.host;
    this.now = opts.now;
  }

  /** True where a host limit applies (the run is held to it). */
  get hostLimited(): boolean {
    return this.host !== undefined;
  }

  remainingMs(): number {
    return this.at - this.now();
  }

  /** Whether `ms` more work fits before the deadline. */
  hasRoomFor(ms: number): boolean {
    return this.remainingMs() > ms;
  }

  /** What limits the run, in a client's words: "Vercel Hobby's 300 s limit". */
  limitPhrase(): string {
    return this.hostBound && this.host ? `${this.host.label}'s ${this.host.sec} s limit` : `the job's ${this.timeoutSec} s timeout`;
  }

  /** The error for a run that ran out of time at a step (a model call's purpose or a step name). */
  stopError(stepOrPurpose: string): HostDeadlineError {
    const at = stepLabel(PURPOSE_STEPS[stepOrPurpose] ?? stepOrPurpose);
    const why = this.hostBound && this.host
      ? `the job ran out of time (${this.host.label} allows ${this.host.sec} s). ${this.host.canRaise ? "Raise the plan or lower the work." : "Lower the work or run it elsewhere."}`
      : `the job ran out of time (its timeoutSec of ${this.timeoutSec} s). Raise timeoutSec or lower the work.`;
    return new HostDeadlineError(`Stopped at ${at}: ${why}`);
  }
}
