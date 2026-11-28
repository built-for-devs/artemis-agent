// Structured JSON-line logs carrying the run id. Disk hosts write runs/<job>/<run_id>.jsonl;
// serverless hosts write the same lines to stdout. Everything passes the redactor first.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger as OtelLogger } from "@opentelemetry/api";
import { SeverityNumber } from "@opentelemetry/api";
import type { Redactor } from "../gateway/redact.ts";

export type Level = "debug" | "info" | "warn" | "error";

export interface LogSink {
  write(line: string): void;
}

export function fileSink(path: string): LogSink {
  mkdirSync(dirname(path), { recursive: true });
  return { write: (line) => appendFileSync(path, line + "\n") };
}

export function stdoutSink(): LogSink {
  return { write: (line) => process.stdout.write(line + "\n") };
}

export class MemorySink implements LogSink {
  readonly lines: string[] = [];
  write(line: string): void {
    this.lines.push(line);
  }
  records(): Record<string, unknown>[] {
    return this.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

const SEVERITY: Record<Level, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

export interface RunLogOptions {
  job: string;
  runId: string;
  sink: LogSink;
  redact: Redactor;
  otel?: OtelLogger;
}

export class RunLog {
  readonly job: string;
  runId: string;
  private readonly sink: LogSink;
  private readonly redact: Redactor;
  private readonly otel: OtelLogger | undefined;

  constructor(opts: RunLogOptions) {
    this.job = opts.job;
    this.runId = opts.runId;
    this.sink = opts.sink;
    this.redact = opts.redact;
    this.otel = opts.otel;
  }

  event(event: string, fields: Record<string, unknown> = {}, level: Level = "info"): void {
    const record = this.redact({
      ts: new Date().toISOString(),
      level,
      run_id: this.runId,
      job: this.job,
      event,
      ...fields,
    }) as Record<string, unknown>;
    this.sink.write(JSON.stringify(record));
    this.otel?.emit({
      severityNumber: SEVERITY[level],
      severityText: level,
      body: event,
      attributes: { "artemis.run_id": this.runId, "artemis.job": this.job, "artemis.fields": JSON.stringify(record) },
    });
  }
}
