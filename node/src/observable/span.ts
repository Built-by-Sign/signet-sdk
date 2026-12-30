import {
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type SpanOptions,
  type Tracer,
} from '@opentelemetry/api';

export const ATTR_APP_ERROR_CODE = 'app.error.code';

const ERROR_STATUS_TAGGED_SPANS = new WeakSet<Span>();

/** @internal */
export function hasRecordedAppErrorStatus(span: Span): boolean {
  return ERROR_STATUS_TAGGED_SPANS.has(span);
}

export interface RecordAppErrorOptions {
  /** Target span; defaults to the currently active span. */
  span?: Span;
  /**
   * Whether to mark the span status as ERROR. Defaults to `true`.
   * Set to `false` if you only want to tag `app.error.code` without marking
   * the span status as ERROR.
   */
  markSpanError?: boolean;
}

/**
 * Attaches Signet's `app.error.code` attribute to the active (or provided) span
 * so Signet dashboards can filter errors by business error code. Optionally
 * records `err` as an exception and sets SpanStatusCode.ERROR.
 */
export function recordAppError(
  code: string,
  err?: unknown,
  options: RecordAppErrorOptions = {},
): void {
  const span = options.span ?? trace.getActiveSpan();
  if (!span) {
    return;
  }
  if (code) {
    span.setAttribute(ATTR_APP_ERROR_CODE, code);
  }
  const markSpanError = options.markSpanError ?? true;
  if (err !== undefined && err !== null) {
    const error = err instanceof Error ? err : new Error(String(err));
    span.recordException(error);
    if (markSpanError) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      ERROR_STATUS_TAGGED_SPANS.add(span);
    }
  } else if (markSpanError && code) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: code });
    ERROR_STATUS_TAGGED_SPANS.add(span);
  }
}

/**
 * Ends `span`, recording `err` and setting SpanStatusCode.ERROR when `err` is provided.
 */
export function endSpan(span: Span, err?: unknown): void {
  if (err !== undefined && err !== null) {
    const error = err instanceof Error ? err : new Error(String(err));
    span.recordException(error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
  }
  span.end();
}

/**
 * Executes `fn` inside an active span and automatically records errors and ends the span.
 * Supports both synchronous and async functions.
 */
export async function withSpan<T>(
  tracer: Tracer,
  name: string,
  fn: (span: Span) => T | Promise<T>,
  options?: SpanOptions,
  parentContext?: Context,
): Promise<T> {
  const run = async (span: Span): Promise<T> => {
    try {
      const result = await fn(span);
      endSpan(span);
      return result;
    } catch (err) {
      endSpan(span, err);
      throw err;
    }
  };

  if (parentContext !== undefined) {
    return tracer.startActiveSpan(name, options ?? {}, parentContext, run);
  }
  return tracer.startActiveSpan(name, options ?? {}, run);
}
