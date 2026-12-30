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

export interface HeaderSetterLike {
  set(name: string, value: string): unknown;
}

export type PlainHeadersRecord = Record<string, unknown>;

export type MutableHeadersLike = PlainHeadersRecord | HeaderSetterLike;

const outgoingHeadersSetter: TextMapSetter<MutableHeadersLike> = {
  set(carrier, key, value) {
    if (typeof (carrier as Partial<HeaderSetterLike>).set === 'function') {
      (carrier as HeaderSetterLike).set(key, value);
    } else {
      (carrier as PlainHeadersRecord)[key] = value;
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
 * into `headers`. Supports plain header objects, native Fetch `Headers`, and Axios v1 `AxiosHeaders`.
 */
export function injectTraceHeaders(): Record<string, string>;
export function injectTraceHeaders<T extends MutableHeadersLike>(
  headers: T,
  ctx?: Context,
): T;
export function injectTraceHeaders<T extends MutableHeadersLike = Record<string, string>>(
  headers?: T,
  ctx?: Context,
): T;
export function injectTraceHeaders<T extends MutableHeadersLike = Record<string, string>>(
  headers?: T,
  ctx: Context = otelContext.active(),
): T {
  const target = (headers ?? {}) as T;
  propagation.inject(ctx, target, outgoingHeadersSetter);
  return target;
}

export interface AxiosBeforeRedirectOptionsLike {
  protocol?: string;
  hostname?: string;
  host?: string;
  port?: string | number;
  path?: string;
  href?: string;
  headers?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AxiosBeforeRedirectResponseLike {
  headers?: Record<string, unknown>;
  statusCode?: number;
}

export interface AxiosBeforeRedirectRequestLike {
  url?: string;
  method?: string;
  headers?: Record<string, unknown>;
}

export type AxiosBeforeRedirectFn = (
  options: AxiosBeforeRedirectOptionsLike,
  responseDetails: AxiosBeforeRedirectResponseLike,
  requestDetails: AxiosBeforeRedirectRequestLike,
) => void;

export interface AxiosRequestConfigLike {
  url?: string;
  baseURL?: string;
  headers?: MutableHeadersLike;
  beforeRedirect?: AxiosBeforeRedirectFn;
  maxRedirects?: number;
  adapter?: unknown;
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
   * Optional predicate evaluated per outbound request (and per HTTP redirect hop
   * when Node's `beforeRedirect` hook runs). Return `false` to skip or strip
   * trace/baggage headers (for example, on third-party external APIs).
   */
  shouldPropagate?: (config: AxiosRequestConfigLike) => boolean;
}

const PROPAGATION_HEADER_NAMES = new Set(['traceparent', 'tracestate', 'baggage']);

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

function resolveRedirectTargetUrl(
  options: AxiosBeforeRedirectOptionsLike,
): { url?: string; hostname?: string } {
  if (typeof options.href === 'string' && /^https?:\/\//i.test(options.href)) {
    try {
      const parsed = new URL(options.href);
      return { url: parsed.href, hostname: parsed.hostname.toLowerCase() };
    } catch {
      // Fall through to component reconstruction.
    }
  }
  const rawHost =
    (typeof options.hostname === 'string' && options.hostname.trim()) ||
    (typeof options.host === 'string' && options.host.trim()) ||
    '';
  if (!rawHost) {
    return {};
  }
  const protocol =
    typeof options.protocol === 'string' && options.protocol.trim()
      ? options.protocol.trim()
      : 'http:';
  const hasExplicitPortInHost =
    rawHost.startsWith('[') ? rawHost.includes(']:') : rawHost.includes(':');
  const portSuffix =
    !hasExplicitPortInHost && options.port !== undefined && String(options.port).trim() !== ''
      ? `:${String(options.port).trim()}`
      : '';
  const pathPart = typeof options.path === 'string' && options.path.length > 0 ? options.path : '/';
  const normalizedPath = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
  try {
    const parsed = new URL(`${protocol}//${rawHost}${portSuffix}${normalizedPath}`);
    return { url: parsed.href, hostname: parsed.hostname.toLowerCase() };
  } catch {
    return { hostname: rawHost.replace(/^\[|\]$/g, '').toLowerCase() };
  }
}

function stripPropagationHeaders(headers: Record<string, unknown> | undefined): void {
  if (!headers) {
    return;
  }
  for (const key of Object.keys(headers)) {
    if (PROPAGATION_HEADER_NAMES.has(key.toLowerCase())) {
      delete headers[key];
    }
  }
}

function canCheckRedirectsHopByHop(config: AxiosRequestConfigLike): boolean {
  const adapter = config.adapter;
  if (adapter === undefined) {
    return true;
  }
  if (typeof adapter === 'string') {
    return adapter.toLowerCase() === 'http';
  }
  if (Array.isArray(adapter)) {
    // Axios defaults `config.adapter` to `['xhr', 'http', 'fetch']` and picks the
    // first supported adapter in order. In Node.js, `'xhr'` is unavailable so `'http'`
    // is selected whenever `'http'` appears before `'fetch'` (or no `'fetch'` precedes it).
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
    for (const entry of adapter) {
      if (typeof entry !== 'string') {
        return false;
      }
      const lower = entry.toLowerCase();
      if (lower === 'http') {
        return isNode;
      }
      if (lower === 'xhr') {
        if (!isNode) {
          return false;
        }
        continue;
      }
      // `'fetch'` or any other adapter before `'http'` does not support `beforeRedirect`.
      return false;
    }
    return false;
  }
  return false;
}

/**
 * Returns a zero-dependency Axios request interceptor that propagates the active
 * trace context (`traceparent`, `tracestate`, and optional `baggage`) on outbound HTTP calls.
 *
 * Pass `allowedHosts` or `shouldPropagate` when sharing an Axios instance across
 * internal services and third-party external APIs so trace/baggage headers are not
 * leaked to untrusted origins. When either guard is configured, the interceptor also
 * wraps `beforeRedirect` to re-evaluate each redirect hop and strip `traceparent`,
 * `tracestate`, and `baggage` if the redirect target is not permitted (or disables
 * automatic redirects when using an adapter that cannot run `beforeRedirect`).
 *
 * Usage:
 * `axiosInstance.interceptors.request.use(createAxiosTraceInterceptor({ allowedHosts: [/\.internal$/] }))`
 */
export function createAxiosTraceInterceptor(
  options: AxiosTraceInterceptorOptions = {},
): <T extends AxiosRequestConfigLike>(config: T) => T {
  const { allowedHosts, shouldPropagate } = options;
  const hasOriginGuard = allowedHosts !== undefined || shouldPropagate !== undefined;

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

    if (hasOriginGuard) {
      if (!canCheckRedirectsHopByHop(config)) {
        if (config.maxRedirects === undefined || config.maxRedirects > 0) {
          config.maxRedirects = 0;
        }
      } else {
        const previousBeforeRedirect = config.beforeRedirect;
        config.beforeRedirect = (redirectOptions, responseDetails, requestDetails) => {
          const { url, hostname } = resolveRedirectTargetUrl(redirectOptions);
          let allowed = true;
          if (allowedHosts !== undefined && !isAllowedHost(hostname, allowedHosts)) {
            allowed = false;
          }
          if (allowed && shouldPropagate) {
            const hopConfig: AxiosRequestConfigLike = {
              ...(url !== undefined ? { url } : {}),
              headers: redirectOptions.headers,
            };
            if (!shouldPropagate(hopConfig)) {
              allowed = false;
            }
          }
          if (!allowed) {
            stripPropagationHeaders(redirectOptions.headers);
          }
          previousBeforeRedirect?.(redirectOptions, responseDetails, requestDetails);
        };
      }
    }

    return config;
  };
}
