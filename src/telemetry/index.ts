// One trace per run: a root span for the job and a child span per step. Spans are written
// as JSON lines into the run log always, and exported over OTLP when
// OTEL_EXPORTER_OTLP_ENDPOINT is set. Only the OpenTelemetry SDK is used; no vendor SDKs.
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { context, SpanStatusCode, trace, type Attributes, type Span, type Tracer } from "@opentelemetry/api";
import { ExportResultCode, hrTimeToMilliseconds, type ExportResult } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { ArtemisConfig } from "../config.ts";
import type { Redactor } from "../gateway/redact.ts";
import { fileSink, RunLog, stdoutSink, type LogSink } from "./logger.ts";
import { pruneRuns } from "./prune.ts";

export type TelemetryMode = "local" | "otlp";

export function telemetryMode(envVars: NodeJS.ProcessEnv = process.env): TelemetryMode {
  return envVars["OTEL_EXPORTER_OTLP_ENDPOINT"] ? "otlp" : "local";
}

/** Hosts with a disk keep run logs in files; serverless hosts log to stdout. */
export function hasDisk(host: ArtemisConfig["host"]): boolean {
  return host === "local" || host === "railway";
}

/** Run ids and job names become path segments, so only these characters are allowed. */
export const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;

export function runLogPath(config: ArtemisConfig, job: string, runId: string): string {
  if (!SAFE_SEGMENT.test(job)) throw new Error(`job name ${JSON.stringify(job)} is not safe in a log path`);
  if (!SAFE_SEGMENT.test(runId)) throw new Error(`run id ${JSON.stringify(runId)} is not safe in a log path`);
  return join(resolve(config.logs.dir), job, `${runId}.jsonl`);
}

/** Writes finished spans into the run log as JSON lines. */
export class JsonLineSpanExporter implements SpanExporter {
  private readonly getLog: () => RunLog;
  constructor(getLog: () => RunLog) {
    this.getLog = getLog;
  }
  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    for (const s of spans) {
      this.getLog().event("span", {
        name: s.name,
        trace_id: s.spanContext().traceId,
        span_id: s.spanContext().spanId,
        parent_span_id: s.parentSpanContext?.spanId ?? null,
        duration_ms: Math.round(hrTimeToMilliseconds(s.duration)),
        status: s.status.code === SpanStatusCode.ERROR ? "error" : "ok",
        attributes: s.attributes,
      });
    }
    done({ code: ExportResultCode.SUCCESS });
  }
  async shutdown(): Promise<void> {}
}

/**
 * Hands exporters a redacted view of each span: attributes and the status message pass the
 * redactor first, so a key in an error never leaves the process. The SDK's spans are untouched.
 */
export class RedactingSpanExporter implements SpanExporter {
  private readonly inner: SpanExporter;
  private readonly redact: Redactor;
  constructor(inner: SpanExporter, redact: Redactor) {
    this.inner = inner;
    this.redact = redact;
  }
  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    const views = spans.map((s) => {
      const view = Object.create(s) as ReadableSpan;
      const status = s.status.message === undefined ? s.status : { ...s.status, message: String(this.redact(s.status.message)) };
      Object.defineProperties(view, {
        attributes: { value: this.redact(s.attributes) as Attributes, enumerable: true },
        status: { value: status, enumerable: true },
      });
      return view;
    });
    this.inner.export(views, done);
  }
  async shutdown(): Promise<void> {
    await this.inner.shutdown();
  }
  async forceFlush(): Promise<void> {
    await this.inner.forceFlush?.();
  }
}

export interface Telemetry {
  readonly mode: TelemetryMode;
  readonly log: RunLog;
  readonly tracer: Tracer;
  readonly root: Span;
  /** Runs fn inside a child span of the root; records errors and ends the span. */
  span<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T>;
  /** Renames the log file target once Quiver has issued the run id. */
  setRunId(runId: string): void;
  end(status: "done" | "failed", attributes?: Attributes): Promise<void>;
}

export interface TelemetryOptions {
  config: ArtemisConfig;
  job: string;
  runId: string;
  redact: Redactor;
  /** Replaces the file or stdout sink (tests, `artemis eval`). */
  sink?: LogSink;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Extra span exporters (tests); each gets the redacted view, like OTLP. */
  exporters?: SpanExporter[];
}

/** A buffered line with its placeholder run id replaced by the real one. */
function withRunId(line: string, from: string, to: string): string {
  try {
    const r = JSON.parse(line) as Record<string, unknown>;
    return r["run_id"] === from ? JSON.stringify({ ...r, run_id: to }) : line;
  } catch {
    return line;
  }
}

export function startTelemetry(opts: TelemetryOptions): Telemetry {
  const mode = telemetryMode(opts.env);
  const disk = hasDisk(opts.config.host);
  let runId = opts.runId;
  const sinkFor = (id: string): LogSink =>
    opts.sink ?? (disk ? fileSink(runLogPath(opts.config, opts.job, id)) : stdoutSink());
  // On disk, lines written before Quiver issues the run id go to local-*.jsonl at once (a crash
  // loses nothing), then move into the run's own file when the id comes. Only a run that never
  // gets an id (a failed start, a refusal) keeps its local-* file.
  const moveLocal = (from: string, to: LogSink, id: string): void => {
    if (!disk || opts.sink) return;
    const path = runLogPath(opts.config, opts.job, from);
    if (!existsSync(path)) return;
    for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) to.write(withRunId(line, from, id));
    unlinkSync(path);
  };
  if (disk && !opts.sink) pruneRuns(resolve(opts.config.logs.dir), opts.config.logs.retentionDays, opts.now ?? new Date());

  const resource = resourceFromAttributes({ "service.name": "artemis-agent", "artemis.job": opts.job });
  let loggerProvider: LoggerProvider | undefined;
  if (mode === "otlp") {
    loggerProvider = new LoggerProvider({ resource, processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })] });
  }
  const otelLogger = loggerProvider?.getLogger("artemis-agent");
  let log = new RunLog({ job: opts.job, runId, sink: sinkFor(runId), redact: opts.redact, ...(otelLogger ? { otel: otelLogger } : {}) });

  const processors: SpanProcessor[] = [new SimpleSpanProcessor({ exporter: new RedactingSpanExporter(new JsonLineSpanExporter(() => log), opts.redact) })];
  for (const e of opts.exporters ?? []) processors.push(new SimpleSpanProcessor({ exporter: new RedactingSpanExporter(e, opts.redact) }));
  if (mode === "otlp") processors.push(new BatchSpanProcessor({ exporter: new RedactingSpanExporter(new OTLPTraceExporter(), opts.redact) }));
  const provider = new TracerProvider({ resource, spanProcessors: processors });
  const tracer = provider.getTracer("artemis-agent");
  const root = tracer.startSpan(`job ${opts.job}`, { attributes: { "artemis.job": opts.job, "artemis.run_id": runId } });
  const rootCtx = trace.setSpan(context.active(), root);

  return {
    mode,
    get log() {
      return log;
    },
    tracer,
    root,
    async span<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
      const span = tracer.startSpan(name, { attributes: { ...attributes, "artemis.run_id": runId } }, rootCtx);
      try {
        const out = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return out;
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        span.end();
      }
    },
    setRunId(id: string) {
      if (id === runId) return;
      if (!SAFE_SEGMENT.test(id)) {
        // Keep writing to the current file; record the id instead of joining it into a path.
        log.event("run_id.unsafe", { run_id_given: id.slice(0, 100) }, "warn");
        return;
      }
      const previous = runId;
      runId = id;
      root.setAttribute("artemis.run_id", id);
      const sink = sinkFor(id);
      try {
        moveLocal(previous, sink, id);
      } catch (err) {
        // The lines stay in the local file; the run's own file starts here.
        log.event("run_log.move_failed", { from: previous, error: err instanceof Error ? err.message : String(err) }, "warn");
      }
      log = new RunLog({ job: opts.job, runId: id, sink, redact: opts.redact, ...(otelLogger ? { otel: otelLogger } : {}) });
    },
    async end(status, attributes = {}) {
      root.setAttributes({ ...attributes, "artemis.status": status });
      root.setStatus({ code: status === "done" ? SpanStatusCode.OK : SpanStatusCode.ERROR });
      root.end();
      await provider.forceFlush().catch(() => undefined);
      await provider.shutdown().catch(() => undefined);
      await loggerProvider?.shutdown().catch(() => undefined);
    },
  };
}

/** Sends one test span to the OTLP endpoint and reports whether it was accepted. */
export async function sendTestSpan(exporter: SpanExporter = new OTLPTraceExporter()): Promise<{ ok: boolean; error?: string }> {
  const provider = new TracerProvider({ resource: resourceFromAttributes({ "service.name": "artemis-agent" }) });
  const span = provider.getTracer("artemis-doctor").startSpan("artemis doctor test span");
  span.end();
  const readable = span as unknown as ReadableSpan;
  const result = await new Promise<ExportResult>((done) => exporter.export([readable], done));
  await exporter.shutdown().catch(() => undefined);
  await provider.shutdown().catch(() => undefined);
  return result.code === ExportResultCode.SUCCESS ? { ok: true } : { ok: false, error: result.error?.message ?? "export failed" };
}
