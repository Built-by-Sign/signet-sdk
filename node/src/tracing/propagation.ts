import {
  context as otelContext,
  propagation,
  type Context,
  type TextMapGetter,
  type TextMapSetter,
} from '@opentelemetry/api';

export type IncomingHeadersLike = Record<string, string | string[] | undefined>;

const incomingHeadersGetter: TextMapGetter<IncomingHeadersLike> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    const direct = carrier[key];
    if (direct !== undefined) {
      return direct;
    }
    const lower = key.toLowerCase();
    if (carrier[lower] !== undefined) {
      return carrier[lower];
    }
    for (const [k, v] of Object.entries(carrier)) {
      if (k.toLowerCase() === lower) {
        return v;
      }
    }
    return undefined;
  },
};

export interface MutableHeadersLike {
  set?(name: string, value: string): unknown;
  [key: string]: unknown;
}

const outgoingHeadersSetter: TextMapSetter<MutableHeadersLike> = {
  set(carrier, key, value) {
    if (typeof carrier.set === 'function') {
      carrier.set(key, value);
    } else {
      carrier[key] = value;
    }
  },
};

/**
 * Extracts W3C TraceContext / Baggage from incoming HTTP headers (case-insensitive).
 */
export function extractTraceContext(
  headers: IncomingHeadersLike | undefined,
  parentContext: Context = otelContext.active(),
): Context {
  if (!headers) {
    return parentContext;
  }
  return propagation.extract(parentContext, headers, incomingHeadersGetter);
}

/**
 * Injects W3C TraceContext / Baggage headers from the active (or supplied) context
 * into `headers`. Supports plain header objects, `Headers`, and Axios v1 `AxiosHeaders`.
 */
export function injectTraceHeaders<T extends MutableHeadersLike = Record<string, string>>(
  headers?: T,
  ctx: Context = otelContext.active(),
): T {
  const target = (headers ?? {}) as T;
  propagation.inject(ctx, target, outgoingHeadersSetter);
  return target;
}

export interface AxiosRequestConfigLike {
  headers?: MutableHeadersLike;
}

/**
 * Returns a zero-dependency Axios request interceptor that propagates the active
 * trace context (`traceparent`, `tracestate`, `baggage`) on outbound HTTP calls.
 *
 * Usage:
 * `axiosInstance.interceptors.request.use(createAxiosTraceInterceptor())`
 */
export function createAxiosTraceInterceptor(): <T extends AxiosRequestConfigLike>(
  config: T,
) => T {
  return <T extends AxiosRequestConfigLike>(config: T): T => {
    if (!config.headers) {
      config.headers = {};
    }
    injectTraceHeaders(config.headers);
    return config;
  };
}
