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
  url?: string;
  baseURL?: string;
  headers?: MutableHeadersLike;
}

export interface AxiosTraceInterceptorOptions {
  /**
   * Optional allowlist of target hostnames (exact string, case-insensitive, or RegExp)
   * permitted to receive propagated trace/baggage headers. Relative URLs without a
   * `baseURL` are allowed only when `shouldPropagate` permits them or no `allowedHosts`
   * restriction is configured.
   */
  allowedHosts?: ReadonlyArray<string | RegExp>;
  /**
   * Optional predicate evaluated per outbound request. Return `false` to skip
   * injecting trace/baggage headers (for example, on third-party external APIs).
   */
  shouldPropagate?: (config: AxiosRequestConfigLike) => boolean;
}

function resolveRequestHostname(config: AxiosRequestConfigLike): string | undefined {
  const rawUrl = config.url?.trim();
  const rawBase = config.baseURL?.trim();
  if (!rawUrl && !rawBase) {
    return undefined;
  }
  try {
    if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
      return new URL(rawUrl).hostname.toLowerCase();
    }
    if (rawBase && /^https?:\/\//i.test(rawBase)) {
      return new URL(rawUrl ?? '', rawBase).hostname.toLowerCase();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isAllowedHost(
  hostname: string | undefined,
  allowedHosts: ReadonlyArray<string | RegExp>,
): boolean {
  if (!hostname) {
    return false;
  }
  for (const rule of allowedHosts) {
    if (typeof rule === 'string') {
      if (hostname === rule.toLowerCase()) {
        return true;
      }
    } else {
      if (rule.global || rule.sticky) {
        rule.lastIndex = 0;
      }
      if (rule.test(hostname)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns a zero-dependency Axios request interceptor that propagates the active
 * trace context (`traceparent`, `tracestate`, and optional `baggage`) on outbound HTTP calls.
 *
 * Pass `allowedHosts` or `shouldPropagate` when sharing an Axios instance across
 * internal services and third-party external APIs so trace/baggage headers are not
 * leaked to untrusted origins.
 *
 * Usage:
 * `axiosInstance.interceptors.request.use(createAxiosTraceInterceptor({ allowedHosts: [/\.internal$/] }))`
 */
export function createAxiosTraceInterceptor(
  options: AxiosTraceInterceptorOptions = {},
): <T extends AxiosRequestConfigLike>(config: T) => T {
  const { allowedHosts, shouldPropagate } = options;
  return <T extends AxiosRequestConfigLike>(config: T): T => {
    if (shouldPropagate && !shouldPropagate(config)) {
      return config;
    }
    if (allowedHosts !== undefined) {
      const hostname = resolveRequestHostname(config);
      if (!isAllowedHost(hostname, allowedHosts)) {
        return config;
      }
    }
    if (!config.headers) {
      config.headers = {};
    }
    injectTraceHeaders(config.headers);
    return config;
  };
}
