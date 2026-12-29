import {
  SpanStatusCode,
  type Context,
  type Span,
  type SpanOptions,
  type Tracer,
} from '@opentelemetry/api';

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
