import {
  context as otelContext,
  SeverityNumber,
  type AnyValue,
  type Context,
  type Logger as OTelLogger,
  type LoggerProvider as OTelLoggerProvider,
} from '@opentelemetry/api';
import type { LogLevel } from '../config.js';
import {
  getServiceLogFields,
  getTraceLogFields,
  KEY_ERROR,
  KEY_LEVEL,
  KEY_MESSAGE,
  KEY_TIMESTAMP,
  type ServiceIdentity,
} from './structured.js';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const LEVEL_SEVERITY: Record<LogLevel, { severityNumber: SeverityNumber; severityText: string }> = {
  debug: { severityNumber: SeverityNumber.DEBUG, severityText: 'DEBUG' },
  info: { severityNumber: SeverityNumber.INFO, severityText: 'INFO' },
  warn: { severityNumber: SeverityNumber.WARN, severityText: 'WARN' },
  error: { severityNumber: SeverityNumber.ERROR, severityText: 'ERROR' },
};

export interface StructuredLogRecord {
  time: Date;
  level: LogLevel;
  message: string;
  attributes: Record<string, unknown>;
  context?: Context;
}

export interface LogSink {
  emit(record: StructuredLogRecord): void;
}

export interface SignetLogger {
  debug(message: string, attributes?: Record<string, unknown>, ctx?: Context): void;
  info(message: string, attributes?: Record<string, unknown>, ctx?: Context): void;
  warn(message: string, attributes?: Record<string, unknown>, ctx?: Context): void;
  error(message: string, attributes?: Record<string, unknown>, ctx?: Context): void;
  log(level: LogLevel, message: string, attributes?: Record<string, unknown>, ctx?: Context): void;
  child(bindings: Record<string, unknown>): SignetLogger;
}

export interface JSONSinkOptions {
  /** Writable stream or writer function. Defaults to process.stdout.write. */
  write?: (line: string) => void;
  /** Minimum level for local JSON output. Defaults to 'info'. */
  level?: LogLevel;
}

export interface CreateLoggerOptions {
  identity: ServiceIdentity;
  /** Optional local sink (e.g. createJSONSink()). */
  sink?: LogSink | null;
  /** Optional OTel LoggerProvider for OTLP log export. */
  loggerProvider?: OTelLoggerProvider;
  /** Minimum level for OTLP export. Defaults to 'info'. */
  otlpLevel?: LogLevel;
  /** Default attributes bound to every record. */
  bindings?: Record<string, unknown>;
}

function serializeError(err: Error, seen: WeakSet<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: err.name,
    message: err.message,
    ...(err.stack ? { stack: err.stack } : {}),
  };
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') {
    out.code = code;
  }
  const cause = (err as { cause?: unknown }).cause;
  if (cause !== undefined) {
    out.cause = sanitizeValue(cause, seen);
  }
  return out;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  const t = typeof value;
  if (t === 'string' || t === 'boolean') {
    return value;
  }
  if (t === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (t === 'bigint') {
    return value.toString();
  }
  if (t === 'symbol' || t === 'function') {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    try {
      if (value instanceof Error) {
        return serializeError(value, seen);
      }
      if (Array.isArray(value)) {
        return value.map((item) => (item === undefined ? null : sanitizeValue(item, seen)));
      }
      if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
        try {
          const jsonVal = (value as { toJSON(): unknown }).toJSON();
          if (jsonVal !== value) {
            return sanitizeValue(jsonVal, seen);
          }
        } catch {
          return '[Unserializable]';
        }
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) {
          out[k] = sanitizeValue(v, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

function safeJSONStringify(value: unknown): string {
  try {
    return JSON.stringify(sanitizeValue(value, new WeakSet<object>()));
  } catch {
    return JSON.stringify({ error: 'failed to serialize log record' });
  }
}

function normalizeAttributes(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const seen = new WeakSet<object>();
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined) {
      out[k] = sanitizeValue(v, seen);
    }
  }
  return out;
}

/**
 * Creates a structured JSON-lines local log sink (defaulting to stdout).
 */
export function createJSONSink(options: JSONSinkOptions = {}): LogSink {
  const write = options.write ?? ((line: string) => process.stdout.write(line));
  const minLevel = options.level ?? 'info';
  return {
    emit(record: StructuredLogRecord): void {
      if (LEVEL_RANK[record.level] < LEVEL_RANK[minLevel]) {
        return;
      }
      const payload: Record<string, unknown> = {
        ...record.attributes,
        [KEY_TIMESTAMP]: record.time.toISOString(),
        [KEY_LEVEL]: record.level.toUpperCase(),
        [KEY_MESSAGE]: record.message,
      };
      write(`${safeJSONStringify(payload)}\n`);
    },
  };
}

class DefaultSignetLogger implements SignetLogger {
  private readonly identity: ServiceIdentity;
  private readonly serviceFields: Record<string, unknown>;
  private readonly sink: LogSink | null;
  private readonly otelLogger: OTelLogger | undefined;
  private readonly otlpLevel: LogLevel;
  private readonly bindings: Record<string, unknown>;

  constructor(options: CreateLoggerOptions) {
    if (!options.sink && !options.loggerProvider) {
      throw new Error('signet/logging: sink is required when OTLP logging is disabled');
    }
    this.identity = options.identity;
    this.serviceFields = { ...getServiceLogFields(options.identity) };
    this.sink = options.sink ?? null;
    this.otlpLevel = options.otlpLevel ?? 'info';
    this.bindings = options.bindings ? { ...options.bindings } : {};
    this.otelLogger = options.loggerProvider?.getLogger(
      options.identity.serviceName,
      options.identity.serviceVersion,
    );
  }

  debug(message: string, attributes?: Record<string, unknown>, ctx?: Context): void {
    this.log('debug', message, attributes, ctx);
  }

  info(message: string, attributes?: Record<string, unknown>, ctx?: Context): void {
    this.log('info', message, attributes, ctx);
  }

  warn(message: string, attributes?: Record<string, unknown>, ctx?: Context): void {
    this.log('warn', message, attributes, ctx);
  }

  error(message: string, attributes?: Record<string, unknown>, ctx?: Context): void {
    this.log('error', message, attributes, ctx);
  }

  log(
    level: LogLevel,
    message: string,
    attributes?: Record<string, unknown>,
    ctx?: Context,
  ): void {
    const activeCtx = ctx ?? otelContext.active();
    const now = new Date();
    const rawMerged = {
      ...this.bindings,
      ...(attributes ?? {}),
    };
    const rawException = rawMerged[KEY_ERROR] instanceof Error ? rawMerged[KEY_ERROR] : undefined;
    const userAttrs = normalizeAttributes(rawMerged);

    if (this.sink) {
      const traceFields = getTraceLogFields(activeCtx);
      // Service and trace fields take precedence over user attributes so core correlation keys cannot be clobbered.
      this.sink.emit({
        time: now,
        level,
        message,
        attributes: {
          ...userAttrs,
          ...this.serviceFields,
          ...traceFields,
        },
        context: activeCtx,
      });
    }

    if (this.otelLogger && LEVEL_RANK[level] >= LEVEL_RANK[this.otlpLevel]) {
      const severity = LEVEL_SEVERITY[level];
      this.otelLogger.emit({
        timestamp: now,
        severityNumber: severity.severityNumber,
        severityText: severity.severityText,
        body: message,
        attributes: userAttrs as Record<string, AnyValue>,
        ...(rawException !== undefined ? { exception: rawException } : {}),
        context: activeCtx,
      });
    }
  }

  child(bindings: Record<string, unknown>): SignetLogger {
    return new DefaultSignetLogger({
      identity: this.identity,
      sink: this.sink,
      loggerProvider: this.otelLogger
        ? { getLogger: () => this.otelLogger! }
        : undefined,
      otlpLevel: this.otlpLevel,
      bindings: { ...this.bindings, ...bindings },
    });
  }
}

export function createLogger(options: CreateLoggerOptions): SignetLogger {
  return new DefaultSignetLogger(options);
}
