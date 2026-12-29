import {
  context as otelContext,
  metrics as otelMetrics,
  SpanKind,
  SpanStatusCode,
  trace as otelTrace,
  type Histogram,
  type Meter,
  type Tracer,
} from '@opentelemetry/api';
import { hasRecordedAppErrorStatus } from '../../observable/span.js';
import type { IncomingHeadersLike } from '../../tracing/propagation.js';
import { extractTraceContext } from '../../tracing/propagation.js';

export interface ExpressRequestLike {
  method?: string;
  url?: string;
  originalUrl?: string;
  baseUrl?: string;
  path?: string;
  headers?: IncomingHeadersLike;
  protocol?: string;
  route?: {
    path?: string | RegExp | Array<string | RegExp>;
  };
}

export interface ExpressResponseLike {
  statusCode: number;
  headersSent?: boolean;
  writableEnded?: boolean;
  once(event: 'finish' | 'close', listener: () => void): unknown;
  off?(event: 'finish' | 'close', listener: () => void): unknown;
  removeListener?(event: 'finish' | 'close', listener: () => void): unknown;
}

export type ExpressNextFunction = (err?: unknown) => void;

export type ExpressMiddleware = (
  req: ExpressRequestLike,
  res: ExpressResponseLike,
  next: ExpressNextFunction,
) => void;

export interface ExpressMiddlewareOptions {
  /** Custom tracer; defaults to the global OTel tracer. */
  tracer?: Tracer;
  /** Custom meter; defaults to the global OTel meter. */
  meter?: Meter;
  /** Instrumentation scope name when resolving global tracer/meter. Defaults to `'signet.http'`. */
  scopeName?: string;
  /**
   * Exact pathnames or regex patterns skipped by tracing/metrics (e.g. health probes).
   * Defaults to `['/healthz', '/readyz']`.
   */
  ignorePaths?: ReadonlyArray<string | RegExp>;
  /** Optional predicate; returning `true` bypasses instrumentation for the request. */
  ignoreRequest?: (req: ExpressRequestLike) => boolean;
  /**
   * Custom route resolver. If omitted, derives `req.baseUrl + req.route.path`
   * when matched by Express (never falling back to raw URL to prevent high cardinality).
   */
  resolveRoute?: (req: ExpressRequestLike) => string | undefined;
  /**
   * Whether to record `http.server.request.duration` histogram metric. Defaults to `true`.
   */
  recordMetrics?: boolean;
}

const DEFAULT_IGNORE_PATHS: ReadonlyArray<string> = ['/healthz', '/readyz'];

const HTTP_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
];

function extractPathname(rawUrl: string | undefined): string {
  if (!rawUrl) {
    return '/';
  }
  const q = rawUrl.indexOf('?');
  const path = q === -1 ? rawUrl : rawUrl.slice(0, q);
  return path || '/';
}

function normalizeRoutePart(part: string | RegExp | Array<string | RegExp> | undefined): string | undefined {
  if (part === undefined) {
    return undefined;
  }
  if (typeof part === 'string') {
    return part;
  }
  if (part instanceof RegExp) {
    return part.source;
  }
  if (Array.isArray(part) && part.length > 0) {
    return normalizeRoutePart(part[0]);
  }
  return undefined;
}

/**
 * Extracts the Express matched route template (`req.baseUrl + req.route.path`).
 * Returns `undefined` if no Express route matched — never falls back to raw URL.
 */
export function resolveExpressRoute(req: ExpressRequestLike): string | undefined {
  const routePath = normalizeRoutePart(req.route?.path);
  if (!routePath) {
    return undefined;
  }
  const base = req.baseUrl ?? '';
  if (!base) {
    return routePath.startsWith('/') ? routePath : `/${routePath}`;
  }
  const cleanBase = base.endsWith('/') ? base.slice(0, -1) : base;
  if (routePath === '/') {
    return cleanBase || '/';
  }
  const cleanRoute = routePath.startsWith('/') ? routePath : `/${routePath}`;
  return `${cleanBase}${cleanRoute}`;
}

function shouldIgnorePath(
  pathname: string,
  ignorePaths: ReadonlyArray<string | RegExp>,
): boolean {
  for (const rule of ignorePaths) {
    if (typeof rule === 'string') {
      if (pathname === rule) {
        return true;
      }
    } else {
      if (rule.global || rule.sticky) {
        rule.lastIndex = 0;
      }
      if (rule.test(pathname)) {
        return true;
      }
    }
  }
  return false;
}

function removeEventListener(
  res: ExpressResponseLike,
  event: 'finish' | 'close',
  listener: () => void,
): void {
  if (typeof res.off === 'function') {
    res.off(event, listener);
  } else if (typeof res.removeListener === 'function') {
    res.removeListener(event, listener);
  }
}

/**
 * Zero-dependency Express 4 / Express 5 middleware for Signet observability.
 *
 * - Extracts W3C `traceparent`/`baggage` from incoming headers
 * - Creates a `SpanKind.SERVER` span and binds it to `AsyncLocalStorage` for the
 *   full request lifecycle (controllers, services, DB/Redis calls, logs)
 * - Populates `http.request.method`, `http.route` (matched route template only),
 *   and `http.response.status_code` for Signet's `service-observability` dashboard
 * - Marks 5xx responses as `SpanStatusCode.ERROR`
 * - Records `http.server.request.duration` histogram with bounded attributes
 */
export function createExpressMiddleware(
  options: ExpressMiddlewareOptions = {},
): ExpressMiddleware {
  const scopeName = options.scopeName ?? 'signet.http';
  const ignorePaths = options.ignorePaths ?? DEFAULT_IGNORE_PATHS;
  const resolveRoute = options.resolveRoute ?? resolveExpressRoute;
  const recordMetrics = options.recordMetrics ?? true;

  let durationHistogram: Histogram | undefined;
  let lastMeter: Meter | undefined;

  const getDurationHistogram = (): Histogram | undefined => {
    if (!recordMetrics) {
      return undefined;
    }
    const meter = options.meter ?? otelMetrics.getMeter(scopeName);
    if (meter !== lastMeter) {
      lastMeter = meter;
      durationHistogram = meter.createHistogram('http.server.request.duration', {
        description: 'Duration of inbound HTTP requests',
        unit: 's',
        advice: { explicitBucketBoundaries: HTTP_DURATION_BUCKETS },
      });
    }
    return durationHistogram;
  };

  return (req, res, next) => {
    const pathname = extractPathname(req.originalUrl ?? req.url ?? req.path);
    if (
      shouldIgnorePath(pathname, ignorePaths) ||
      (options.ignoreRequest && options.ignoreRequest(req))
    ) {
      next();
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const tracer = options.tracer ?? otelTrace.getTracer(scopeName);
    const parentCtx = extractTraceContext(req.headers);

    const span = tracer.startSpan(
      method,
      {
        kind: SpanKind.SERVER,
        attributes: {
          'http.request.method': method,
          'url.path': pathname,
          ...(req.protocol ? { 'url.scheme': req.protocol } : {}),
        },
      },
      parentCtx,
    );

    const activeCtx = otelTrace.setSpan(parentCtx, span);
    const startNs = process.hrtime.bigint();
    let ended = false;

    const finalize = (aborted: boolean, err?: unknown) => {
      if (ended) {
        return;
      }
      ended = true;
      removeEventListener(res, 'finish', onFinish);
      removeEventListener(res, 'close', onClose);

      const abortedWithoutResponse = aborted && !res.writableEnded;
      const hasResponseStatus =
        (!abortedWithoutResponse || Boolean(res.headersSent)) &&
        Number.isInteger(res.statusCode) &&
        res.statusCode > 0;
      const statusCode = hasResponseStatus ? res.statusCode : undefined;
      const route = resolveRoute(req);

      if (route) {
        span.setAttribute('http.route', route);
        span.updateName(`${method} ${route}`);
      }
      if (statusCode !== undefined) {
        span.setAttribute('http.response.status_code', statusCode);
      }

      if (err !== undefined && err !== null) {
        const error = err instanceof Error ? err : new Error(String(err));
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      } else if (statusCode !== undefined && statusCode >= 500) {
        if (!hasRecordedAppErrorStatus(span)) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: `HTTP ${statusCode}`,
          });
        }
      } else if (abortedWithoutResponse) {
        span.setAttribute('http.request.aborted', true);
      }

      const histogram = getDurationHistogram();
      if (histogram) {
        const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
        histogram.record(durationSec, {
          'http.request.method': method,
          ...(route ? { 'http.route': route } : {}),
          ...(statusCode !== undefined ? { 'http.response.status_code': statusCode } : {}),
        });
      }

      span.end();
    };

    const onFinish = () => finalize(false);
    const onClose = () => finalize(true);

    res.once('finish', onFinish);
    res.once('close', onClose);

    otelContext.with(activeCtx, () => {
      try {
        next();
      } catch (err) {
        finalize(false, err);
        throw err;
      }
    });
  };
}
