import {
  SpanStatusCode,
  type Attributes,
  type Context,
  type Counter,
  type Histogram,
  type Meter,
  type MetricAttributes,
  type Span,
  type Tracer,
} from '@opentelemetry/api';

export const DEFAULT_LATENCY_BUCKETS = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1,
] as const;

export interface OpOptions {
  /** Explicit histogram bucket boundaries in seconds. */
  buckets?: number[];
  /**
   * Whitelist of attribute keys allowed as metric labels.
   *
   * By default metrics only carry an automatic `status="ok"|"error"` label so
   * high-cardinality attributes stay on the span without exploding metric series.
   */
  metricLabels?: string[];
}

export class ObservableOp {
  private readonly tracer: Tracer;
  private readonly counter: Counter;
  private readonly latency: Histogram;
  private readonly metricLabels: ReadonlySet<string>;

  constructor(meter: Meter, tracer: Tracer, name: string, options: OpOptions = {}) {
    const buckets = options.buckets ?? [...DEFAULT_LATENCY_BUCKETS];
    this.tracer = tracer;
    this.counter = meter.createCounter(`${name}_total`, {
      description: `Total ${name} operations`,
    });
    this.latency = meter.createHistogram(`${name}_seconds`, {
      description: `${name} operation latency`,
      unit: 's',
      advice: {
        explicitBucketBoundaries: buckets,
      },
    });
    this.metricLabels = new Set(options.metricLabels ?? []);
  }

  /**
   * Wraps an operation with an active tracing span plus counter and latency metrics.
   * Full `attrs` are attached to the span; only whitelisted `metricLabels` and
   * `status="ok"|"error"` are attached to the metrics.
   */
  async observe<T>(
    spanName: string,
    attrs: Attributes | undefined,
    fn: (span: Span) => T | Promise<T>,
    parentContext?: Context,
  ): Promise<T> {
    const spanOptions = attrs ? { attributes: attrs } : {};
    const run = async (span: Span): Promise<T> => {
      const startNs = process.hrtime.bigint();
      try {
        const result = await fn(span);
        this.finish(span, startNs, attrs, undefined);
        return result;
      } catch (err) {
        this.finish(span, startNs, attrs, err);
        throw err;
      } finally {
        span.end();
      }
    };

    if (parentContext !== undefined) {
      return this.tracer.startActiveSpan(spanName, spanOptions, parentContext, run);
    }
    return this.tracer.startActiveSpan(spanName, spanOptions, run);
  }

  private finish(
    span: Span,
    startNs: bigint,
    attrs: Attributes | undefined,
    err: unknown,
  ): void {
    let status: 'ok' | 'error' = 'ok';
    if (err !== undefined) {
      const error = err instanceof Error ? err : new Error(String(err));
      span.recordException(error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      status = 'error';
    }

    const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
    const metricAttrs = this.filterMetricAttrs(attrs, status);
    this.counter.add(1, metricAttrs);
    this.latency.record(durationSec, metricAttrs);
  }

  private filterMetricAttrs(
    attrs: Attributes | undefined,
    status: 'ok' | 'error',
  ): MetricAttributes {
    const out: MetricAttributes = {};
    if (attrs && this.metricLabels.size > 0) {
      for (const [key, value] of Object.entries(attrs)) {
        if (this.metricLabels.has(key) && value !== undefined) {
          out[key] = value;
        }
      }
    }
    out.status = status;
    return out;
  }
}

export function createOp(
  meter: Meter,
  tracer: Tracer,
  name: string,
  options?: OpOptions,
): ObservableOp {
  return new ObservableOp(meter, tracer, name, options);
}
