// An agent crash: an exception that escaped a command. It has no run, so it gets its own log
// (runs/crash/<id>.jsonl on hosts with a disk, stdout otherwise) and goes through the same
// classify, redact, scan and mode steps as any other bug.
import { secretsOf, type ArtemisConfig } from "../config.ts";
import { createRedactor } from "../gateway/redact.ts";
import type { QuiverClient } from "../quiver/client.ts";
import { hasDisk, runLogPath } from "../telemetry/index.ts";
import { fileSink, RunLog, stdoutSink, type LogSink } from "../telemetry/logger.ts";
import { classify } from "./classify.ts";
import { BugReporter, type BugOutcome, type BugOverrides } from "./reporter.ts";

export const CRASH_JOB = "crash";

/** How long a crash report may take before the process exits anyway. */
export const CRASH_REPORT_TIMEOUT_MS = 20_000;

export interface CrashOptions extends BugOverrides {
  config: ArtemisConfig;
  quiver?: QuiverClient | undefined;
  now?: () => Date;
  sink?: LogSink;
}

/** Reports one crash. Never throws. */
export async function reportCrash(err: unknown, opts: CrashOptions): Promise<BugOutcome[]> {
  const { config } = opts;
  if (config.bugReports.mode === "off") return [];
  const now = opts.now ?? (() => new Date());
  const runId = `local-${now().getTime()}`;
  const sink = opts.sink ?? (hasDisk(config.host) ? fileSink(runLogPath(config, CRASH_JOB, runId)) : stdoutSink());
  const log = new RunLog({ job: CRASH_JOB, runId, sink, redact: createRedactor(secretsOf(config)) });
  const reporter = new BugReporter({ ...opts, log: () => log, now });
  reporter.capture({ source: "crash", error: err });
  return reporter.flush();
}

/**
 * The CLI's last word on an exception: load the config, reach Quiver if it can, report, and
 * give up quietly after CRASH_REPORT_TIMEOUT_MS. A config that cannot load reports nothing.
 */
export async function reportCliCrash(err: unknown, deps: { loadConfig: () => Promise<ArtemisConfig>; connect: (config: ArtemisConfig) => Promise<QuiverClient> }): Promise<void> {
  let config: ArtemisConfig;
  try {
    config = await deps.loadConfig();
  } catch {
    return;
  }
  // A normal error (a config problem, auth, an outage) is not a crash: no connection, no report.
  if (config.bugReports.mode === "off" || !classify({ source: "crash", error: err })) return;
  let quiver: QuiverClient | undefined;
  const work = (async () => {
    quiver = await deps.connect(config).catch(() => undefined);
    await reportCrash(err, { config, quiver });
  })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CRASH_REPORT_TIMEOUT_MS);
    timer.unref();
  });
  await Promise.race([work.catch(() => undefined), timeout]);
  clearTimeout(timer);
  await (quiver as QuiverClient | undefined)?.close();
}

/**
 * The CLI's handler for an exception that escaped a command. The exit code is set first, so a
 * process whose event loop drains while the report is pending still exits 1; the finally exits
 * 1 even if reporting throws or leaves a connection open.
 */
export async function handleCliCrash(
  err: unknown,
  deps: { loadConfig: () => Promise<ArtemisConfig>; connect: (config: ArtemisConfig) => Promise<QuiverClient>; uncaught?: boolean },
  exit: (code: number) => never = (code) => process.exit(code),
): Promise<void> {
  process.exitCode = 1;
  try {
    const text = deps.uncaught && err instanceof Error && err.stack ? err.stack : err instanceof Error ? err.message : String(err);
    process.stderr.write(`${text}\n`);
    await reportCliCrash(err, deps);
  } finally {
    exit(1);
  }
}
