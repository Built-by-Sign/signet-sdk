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
  /**
   * Optional fast-path level check so `SignetLogger` can skip attribute
   * normalization when neither the local sink nor OTLP will consume a record.
   */
  isLevelEnabled?(level: LogLevel): boolean;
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

const MAX_SANITIZE_DEPTH = 16;

function safeReadErrorStringField(
  err: Error,
  field: 'name' | 'message' | 'stack',
  fallback: string,
): { value: string; failed: boolean } {
  try {
    const raw = (err as unknown as Record<string, unknown>)[field];
    if (raw === undefined || raw === null) {
      return { value: '', failed: false };
    }
    return { value: typeof raw === 'string' ? raw : String(raw), failed: false };
  } catch {
    return { value: fallback, failed: true };
  }
}

function toSafeOtlpException(err: Error): {
  exception: Error | { name: string; message: string; stack?: string; code?: string | number };
} {
  // Check whether `name`, `message`, `stack`, and `code` can be read safely.
  // If any getter throws or returns a non-string, return a plain snapshot object
  // (which `@opentelemetry/sdk-logs` accepts as `Exception`) so downstream OTLP
  // emission never invokes the throwing getter a second time.
  const name = safeReadErrorStringField(err, 'name', '[Unserializable]');
  const message = safeReadErrorStringField(err, 'message', '[Unserializable]');
  const stack = safeReadErrorStringField(err, 'stack', '[Unserializable]');

  let codeFailed = false;
  let codeValue: string | number | undefined;
  try {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === 'string' || typeof rawCode === 'number') {
      codeValue = rawCode;
    }
  } catch {
    codeFailed = true;
  }

  if (!name.failed && !message.failed && !stack.failed && !codeFailed) {
    return { exception: err };
  }

  return {
    exception: {
      name: name.value || 'Error',
      message: message.value,
      ...(stack.value ? { stack: stack.value } : {}),
      ...(codeValue !== undefined ? { code: codeValue } : {}),
    },
  };
}

function serializeError(
  err: Error,
  seen: WeakSet<object>,
  depth: number,
): Record<string, unknown> {
  const name = safeReadErrorStringField(err, 'name', '[Unserializable]');
  const message = safeReadErrorStringField(err, 'message', '[Unserializable]');
  const stack = safeReadErrorStringField(err, 'stack', '[Unserializable]');

  const out: Record<string, unknown> = {
    name: name.value || 'Error',
    message: message.value,
    ...(stack.value ? { stack: stack.value } : {}),
  };
  try {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') {
      out.code = code;
    }
  } catch {
    // Ignore throwing getters on custom Error subclasses.
  }
  try {
    const cause = (err as { cause?: unknown }).cause;
    if (cause !== undefined) {
      out.cause = sanitizeValue(cause, seen, depth + 1);
    }
  } catch {
    out.cause = '[Unserializable]';
  }
  return out;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>, depth = 0): unknown {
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
    if (depth >= MAX_SANITIZE_DEPTH) {
      return '[MaxDepth]';
    }
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    try {
      if (value instanceof Error) {
        return serializeError(value, seen, depth);
      }
      if (Array.isArray(value)) {
        return value.map((item) =>
          item === undefined ? null : sanitizeValue(item, seen, depth + 1),
        );
      }
      let toJSONFn: unknown;
      try {
        toJSONFn = (value as { toJSON?: unknown }).toJSON;
      } catch {
        return '[Unserializable]';
      }
      if (typeof toJSONFn === 'function') {
        try {
          const jsonVal = (toJSONFn as () => unknown).call(value);
          if (jsonVal !== value) {
            return sanitizeValue(jsonVal, seen, depth + 1);
          }
        } catch {
          return '[Unserializable]';
        }
      }
      const out: Record<string, unknown> = {};
      let keys: string[];
      try {
        keys = Object.keys(value);
      } catch {
        return '[Unserializable]';
      }
      for (const k of keys) {
        if (k === '__proto__') {
          continue;
        }
        let v: unknown;
        try {
          v = (value as Record<string, unknown>)[k];
        } catch {
          out[k] = '[Unserializable]';
          continue;
        }
        if (v !== undefined) {
          out[k] = sanitizeValue(v, seen, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

const PRE_SANITIZED_ATTRS = new WeakSet<Record<string, unknown>>();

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
  let keys: string[];
  try {
    keys = Object.keys(attrs);
  } catch {
    return out;
  }
  for (const k of keys) {
    if (k === '__proto__') {
      continue;
    }
    let v: unknown;
    try {
      v = attrs[k];
    } catch {
      out[k] = '[Unserializable]';
      continue;
    }
    if (v !== undefined) {
      out[k] = sanitizeValue(v, seen, 1);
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
    isLevelEnabled(level: LogLevel): boolean {
      return LEVEL_RANK[level] >= LEVEL_RANK[minLevel];
    },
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
      let serialized: string;
      if (PRE_SANITIZED_ATTRS.has(record.attributes)) {
        try {
          serialized = JSON.stringify(payload);
        } catch {
          serialized = safeJSONStringify(payload);
        }
      } else {
        serialized = safeJSONStringify(payload);
      }
      write(`${serialized}\n`);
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
  private readonly normalizedBindings: Record<string, unknown>;
  private readonly hasBindings: boolean;

  constructor(options: CreateLoggerOptions, otelLoggerOverride?: OTelLogger) {
    const resolvedOtelLogger =
      otelLoggerOverride ??
      options.loggerProvider?.getLogger(
        options.identity.serviceName,
        options.identity.serviceVersion,
      );
    if (!options.sink && !resolvedOtelLogger) {
      throw new Error('signet/logging: sink is required when OTLP logging is disabled');
    }
    this.identity = options.identity;
    this.serviceFields = { ...getServiceLogFields(options.identity) };
    this.sink = options.sink ?? null;
    this.otlpLevel = options.otlpLevel ?? 'info';
    this.bindings = options.bindings ? { ...options.bindings } : {};
    this.hasBindings = Object.keys(this.bindings).length > 0;
    this.normalizedBindings = this.hasBindings ? normalizeAttributes(this.bindings) : {};
    this.otelLogger = resolvedOtelLogger;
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
    const sinkEnabled =
      this.sink !== null && (this.sink.isLevelEnabled ? this.sink.isLevelEnabled(level) : true);
    const otlpEnabled =
      this.otelLogger !== undefined && LEVEL_RANK[level] >= LEVEL_RANK[this.otlpLevel];

    if (!sinkEnabled && !otlpEnabled) {
      return;
    }

    const activeCtx = ctx ?? otelContext.active();
    const now = new Date();
    let rawErrorCandidate: unknown;
    try {
      rawErrorCandidate =
        attributes && Object.prototype.hasOwnProperty.call(attributes, KEY_ERROR)
          ? attributes[KEY_ERROR]
          : this.bindings[KEY_ERROR];
    } catch {
      rawErrorCandidate = undefined;
    }
    const rawException = rawErrorCandidate instanceof Error ? rawErrorCandidate : undefined;

    const normalizedCallAttrs = attributes ? normalizeAttributes(attributes) : undefined;
    const userAttrs: Record<string, unknown> = this.hasBindings
      ? normalizedCallAttrs
        ? { ...this.normalizedBindings, ...normalizedCallAttrs }
        : { ...this.normalizedBindings }
      : (normalizedCallAttrs ?? {});

    if (sinkEnabled && this.sink) {
      const traceFields = getTraceLogFields(activeCtx);
      // Service and trace fields take precedence over user attributes so core correlation keys cannot be clobbered.
      const sinkAttrs: Record<string, unknown> = {
        ...userAttrs,
        ...this.serviceFields,
        ...traceFields,
      };
      PRE_SANITIZED_ATTRS.add(sinkAttrs);
      this.sink.emit({
        time: now,
        level,
        message,
        attributes: sinkAttrs,
        context: activeCtx,
      });
    }

    if (otlpEnabled && this.otelLogger) {
      const severity = LEVEL_SEVERITY[level];
      let otlpAttrs = userAttrs;
      let safeException:
        | Error
        | { name: string; message: string; stack?: string; code?: string | number }
        | undefined;
      if (rawException !== undefined) {
        // Avoid duplicating the full stack trace in both `error` and OTel `exception.*` attributes.
        otlpAttrs = { ...userAttrs };
        delete otlpAttrs[KEY_ERROR];
        safeException = toSafeOtlpException(rawException).exception;
      }
      this.otelLogger.emit({
        timestamp: now,
        severityNumber: severity.severityNumber,
        severityText: severity.severityText,
        body: message,
        attributes: otlpAttrs as Record<string, AnyValue>,
        ...(safeException !== undefined ? { exception: safeException } : {}),
        context: activeCtx,
      });
    }
  }

  child(bindings: Record<string, unknown>): SignetLogger {
    return new DefaultSignetLogger(
      {
        identity: this.identity,
        sink: this.sink,
        otlpLevel: this.otlpLevel,
        bindings: { ...this.bindings, ...bindings },
      },
      this.otelLogger,
    );
  }
}

export function createLogger(options: CreateLoggerOptions): SignetLogger {
  return new DefaultSignetLogger(options);
}
