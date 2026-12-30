import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  context as otelContext,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import {
  createExpressMiddleware,
  resolveExpressRoute,
  type ExpressRequestLike,
  type ExpressResponseLike,
} from '../src/contrib/express/index.js';
import { recordAppError } from '../src/observable/span.js';
import {
  createAxiosTraceInterceptor,
  injectTraceHeaders,
  type AxiosRequestConfigLike,
} from '../src/tracing/propagation.js';

class ManualMetricReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

class FakeResponse extends EventEmitter implements ExpressResponseLike {
  statusCode = 200;
  writableEnded = false;

  finish(statusCode = 200): void {
    this.statusCode = statusCode;
    this.writableEnded = true;
    this.emit('finish');
  }
}

describe('contrib/express & propagation', () => {
  let contextManager: AsyncLocalStorageContextManager;
  let spanExporter: InMemorySpanExporter;
  let tracerProvider: TracerProvider;
  let metricReader: ManualMetricReader;
  let meterProvider: MeterProvider;

  beforeEach(() => {
    contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    otelContext.disable();
    otelContext.setGlobalContextManager(contextManager);

    propagation.disable();
    propagation.setGlobalPropagator(
      new CompositePropagator({
        propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
      }),
    );

    spanExporter = new InMemorySpanExporter();
    tracerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    });
    metricReader = new ManualMetricReader();
    meterProvider = new MeterProvider({ readers: [metricReader] });
  });

  afterEach(async () => {
    await meterProvider.shutdown();
    await tracerProvider.shutdown();
    contextManager.disable();
  });

  it('resolves Express route templates without falling back to raw URL or untrusted req.baseUrl', () => {
    expect(
      resolveExpressRoute({
        baseUrl: '/tenants/tenantA',
        route: { path: '/items/:id' },
      }),
    ).toBe('/items/:id');

    expect(
      resolveExpressRoute(
        {
          baseUrl: '/tenants/tenantA',
          route: { path: '/items/:id' },
        },
        '/tenants/:tenant',
      ),
    ).toBe('/tenants/:tenant/items/:id');

    expect(
      resolveExpressRoute(
        {
          baseUrl: '/api',
          route: { path: '/' },
        },
        '/api',
      ),
    ).toBe('/api');

    expect(
      resolveExpressRoute({
        originalUrl: '/api/users/12345',
      }),
    ).toBeUndefined();
  });

  it('creates SPAN_KIND_SERVER span, extracts parent trace, propagates outbound headers, and records metrics', async () => {
    const middleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
      mountPath: '/api/orders',
    });

    const parentTraceId = '0af7651916cd43dd8448eb211c80319c';
    const parentSpanId = 'b7ad6b7169203331';

    const req: ExpressRequestLike = {
      method: 'GET',
      originalUrl: '/api/orders/98765?verbose=1',
      headers: {
        traceparent: `00-${parentTraceId}-${parentSpanId}-01`,
      },
      protocol: 'http',
    };
    const res = new FakeResponse();

    let outboundHeaders: Record<string, string> = {};
    let axiosConfigHeaders: Record<string, string> = {};

    await new Promise<void>((resolve) => {
      middleware(req, res, () => {
        // Simulate Express router matching the route after middleware ran
        req.baseUrl = '/api/orders';
        req.route = { path: '/:id' };

        // Outbound trace propagation inside async handler
        setTimeout(() => {
          outboundHeaders = injectTraceHeaders();
          const interceptor = createAxiosTraceInterceptor();
          const axiosCfg = interceptor({ headers: {} as Record<string, string> });
          axiosConfigHeaders = axiosCfg.headers as Record<string, string>;

          res.finish(200);
          resolve();
        }, 5);
      });
    });

    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.name).toBe('GET /api/orders/:id');
    expect(span.spanContext().traceId).toBe(parentTraceId);
    expect(span.parentSpanContext?.spanId).toBe(parentSpanId);
    expect(span.attributes['http.request.method']).toBe('GET');
    expect(span.attributes['http.route']).toBe('/api/orders/:id');
    expect(span.attributes['http.response.status_code']).toBe(200);
    expect(span.status.code).toBe(SpanStatusCode.UNSET);

    // Outbound traceparent must share traceId and use this server span as parent
    expect(outboundHeaders.traceparent).toBe(
      `00-${parentTraceId}-${span.spanContext().spanId}-01`,
    );
    expect(axiosConfigHeaders.traceparent).toBe(outboundHeaders.traceparent);

    // HTTP duration metric recorded with low-cardinality http.route
    const collected = await metricReader.collect();
    const duration = collected.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'http.server.request.duration');
    expect(duration).toBeDefined();
    expect(duration!.dataPoints).toHaveLength(1);
    expect(duration!.dataPoints[0]!.attributes['http.route']).toBe('/api/orders/:id');
    expect(duration!.dataPoints[0]!.attributes['http.response.status_code']).toBe(200);
  });

  it('marks 5xx responses as ERROR and captures app.error.code via recordAppError', async () => {
    const middleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
      mountPath: '/api',
    });

    const req: ExpressRequestLike = {
      method: 'POST',
      originalUrl: '/api/claim',
      headers: {},
    };
    const res = new FakeResponse();

    middleware(req, res, () => {
      req.baseUrl = '/api';
      req.route = { path: '/claim' };
      expect(trace.getActiveSpan()).toBeDefined();
      recordAppError('CLAIM_QUOTA_EXCEEDED', new Error('quota exceeded'));
      res.finish(500);
    });

    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.status.message).toBe('quota exceeded');
    expect(span.attributes['app.error.code']).toBe('CLAIM_QUOTA_EXCEEDED');
    expect(span.attributes['http.response.status_code']).toBe(500);
    expect(span.events.some((e) => e.name === 'exception')).toBe(true);
  });

  it('does not record default status 200 when client aborts before headers are sent', async () => {
    const middleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
    });

    const req: ExpressRequestLike = {
      method: 'GET',
      originalUrl: '/api/slow',
      headers: {},
    };
    const res = new FakeResponse(); // default statusCode=200, writableEnded=false

    middleware(req, res, () => {
      res.emit('close');
    });

    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes['http.request.aborted']).toBe(true);
    expect(spans[0]!.attributes['http.response.status_code']).toBeUndefined();

    const collected = await metricReader.collect();
    const duration = collected.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'http.server.request.duration');
    expect(duration?.dataPoints[0]?.attributes['http.response.status_code']).toBeUndefined();
  });

  it('skips configured ignorePaths consistently including stateful /g regexes', () => {
    const middleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
      ignorePaths: ['/healthz', /^\/internal\//g],
    });

    for (let i = 0; i < 4; i++) {
      let nextCalled = false;
      middleware({ method: 'GET', originalUrl: '/internal/ping' }, new FakeResponse(), () => {
        nextCalled = true;
      });
      expect(nextCalled).toBe(true);
    }

    let healthCalled = false;
    middleware({ method: 'GET', originalUrl: '/healthz' }, new FakeResponse(), () => {
      healthCalled = true;
    });
    expect(healthCalled).toBe(true);

    // Absolute-form proxy URI (including uppercase scheme) and hash should also match ignorePaths
    let absHealthCalled = false;
    middleware(
      { method: 'GET', originalUrl: 'HTTP://example.internal/healthz?probe=1' },
      new FakeResponse(),
      () => {
        absHealthCalled = true;
      },
    );
    expect(absHealthCalled).toBe(true);
    expect(spanExporter.getFinishedSpans()).toHaveLength(0);
  });

  it('strips incoming baggage by default and supports trustIncomingTraceContext / allowedHosts filtering', () => {
    const middleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
    });

    const parentTraceId = '0af7651916cd43dd8448eb211c80319c';
    const parentSpanId = 'b7ad6b7169203331';
    const req: ExpressRequestLike = {
      method: 'GET',
      originalUrl: '/api/items',
      headers: {
        traceparent: `00-${parentTraceId}-${parentSpanId}-01`,
        baggage: 'tenant=attacker,role=admin',
      },
    };
    const res = new FakeResponse();

    let internalHeaders: Record<string, string> = {};
    let externalHeaders: Record<string, string> = {};

    middleware(req, res, () => {
      const interceptor = createAxiosTraceInterceptor({
        allowedHosts: ['api.internal', /\.svc\.local$/],
      });
      const internalCfg = interceptor({
        url: 'https://api.internal/v1/charge',
        headers: {} as Record<string, string>,
      });
      const externalCfg = interceptor({
        url: 'https://api.thirdparty.example/webhook',
        headers: {} as Record<string, string>,
      });
      internalHeaders = internalCfg.headers as Record<string, string>;
      externalHeaders = externalCfg.headers as Record<string, string>;
      res.finish(200);
    });

    // Trace context propagated to allowed internal host, but untrusted inbound baggage was stripped
    expect(internalHeaders.traceparent).toContain(parentTraceId);
    expect(internalHeaders.baggage).toBeUndefined();
    // Third-party host receives neither traceparent nor baggage
    expect(externalHeaders.traceparent).toBeUndefined();
    expect(externalHeaders.baggage).toBeUndefined();

    // When trustIncomingTraceContext is false, incoming traceparent is ignored
    const edgeMiddleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
      trustIncomingTraceContext: false,
    });
    const edgeRes = new FakeResponse();
    edgeMiddleware(req, edgeRes, () => {
      edgeRes.finish(200);
    });
    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    expect(spans[1]!.spanContext().traceId).not.toBe(parentTraceId);
  });

  it('normalizes non-standard HTTP methods to _OTHER to prevent metric cardinality explosion', async () => {
    const middleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
    });

    const req: ExpressRequestLike = {
      method: 'FOOBAR_SCAN',
      originalUrl: '/api/test',
      headers: {},
    };
    const res = new FakeResponse();

    middleware(req, res, () => {
      req.route = { path: '/api/test' };
      res.finish(405);
    });

    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe('_OTHER /api/test');
    expect(spans[0]!.attributes['http.request.method']).toBe('_OTHER');
    expect(spans[0]!.attributes['http.request.method_original']).toBe('FOOBAR_SCAN');

    const collected = await metricReader.collect();
    const duration = collected.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'http.server.request.duration');
    expect(duration?.dataPoints[0]?.attributes['http.request.method']).toBe('_OTHER');
  });

  it('keeps http.route bounded across parameterized router mounts (never leaks req.baseUrl tenant IDs)', async () => {
    const middleware = createExpressMiddleware({
      tracer: tracerProvider.getTracer('test-svc'),
      meter: meterProvider.getMeter('test-svc'),
    });

    for (const tenant of ['tenantA', 'tenantB']) {
      const req: ExpressRequestLike = {
        method: 'GET',
        originalUrl: `/tenants/${tenant}/items/42`,
        headers: {},
      };
      const res = new FakeResponse();
      middleware(req, res, () => {
        // Express populates req.baseUrl with concrete matched params on app.use('/tenants/:tenant', router)
        req.baseUrl = `/tenants/${tenant}`;
        req.route = { path: '/items/:id' };
        res.finish(200);
      });
    }

    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    expect(spans[0]!.name).toBe('GET /items/:id');
    expect(spans[1]!.name).toBe('GET /items/:id');
    expect(spans[0]!.attributes['http.route']).toBe('/items/:id');
    expect(spans[1]!.attributes['http.route']).toBe('/items/:id');

    const collected = await metricReader.collect();
    const duration = collected.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'http.server.request.duration');
    expect(duration?.dataPoints).toHaveLength(1);
    expect(duration?.dataPoints[0]?.attributes['http.route']).toBe('/items/:id');
  });

  it('strips traceparent, tracestate, and baggage on cross-host redirects and preserves existing beforeRedirect', () => {
    const parentTraceId = '0af7651916cd43dd8448eb211c80319c';
    const parentSpanId = 'b7ad6b7169203331';
    const activeCtx = propagation.setBaggage(
      trace.setSpanContext(otelContext.active(), {
        traceId: parentTraceId,
        spanId: parentSpanId,
        traceFlags: 1,
      }),
      propagation.createBaggage({ tenant: { value: 'secret' } }),
    );

    const interceptor = createAxiosTraceInterceptor({
      allowedHosts: ['trusted.internal'],
    });

    let callerHookCalls = 0;
    const cfg = otelContext.with(activeCtx, () =>
      interceptor<AxiosRequestConfigLike>({
        url: 'https://trusted.internal/start',
        headers: {
          tracestate: 'vendor=1',
          'x-keep': 'yes',
        } as Record<string, string>,
        beforeRedirect() {
          callerHookCalls++;
        },
      }),
    );

    // Hop 1 (trusted host): headers propagated
    expect((cfg.headers as Record<string, string>).traceparent).toContain(parentTraceId);
    expect((cfg.headers as Record<string, string>).baggage).toBe('tenant=secret');
    expect(cfg.beforeRedirect).toBeTypeOf('function');

    // Hop 2a (still trusted): headers kept
    const trustedHopOptions = {
      protocol: 'https:',
      hostname: 'trusted.internal',
      path: '/next',
      headers: { ...(cfg.headers as Record<string, string>) },
    };
    cfg.beforeRedirect!(trustedHopOptions, { statusCode: 302, headers: {} }, {});
    expect(trustedHopOptions.headers.traceparent).toContain(parentTraceId);
    expect(trustedHopOptions.headers.baggage).toBe('tenant=secret');
    expect(callerHookCalls).toBe(1);

    // Hop 2b (untrusted host): propagation headers stripped, other headers preserved
    const untrustedHopOptions = {
      protocol: 'https:',
      hostname: 'external.attacker.example',
      path: '/steal',
      headers: {
        Traceparent: (cfg.headers as Record<string, string>).traceparent,
        TraceState: 'vendor=1',
        Baggage: (cfg.headers as Record<string, string>).baggage,
        'x-keep': 'yes',
      },
    };
    cfg.beforeRedirect!(untrustedHopOptions, { statusCode: 302, headers: {} }, {});
    expect(untrustedHopOptions.headers.Traceparent).toBeUndefined();
    expect(untrustedHopOptions.headers.TraceState).toBeUndefined();
    expect(untrustedHopOptions.headers.Baggage).toBeUndefined();
    expect(untrustedHopOptions.headers['x-keep']).toBe('yes');
    expect(callerHookCalls).toBe(2);

    // Default Axios adapter chain ['xhr', 'http', 'fetch'] resolves to Node 'http' -> installs beforeRedirect
    const defaultChainCfg = otelContext.with(activeCtx, () =>
      interceptor<AxiosRequestConfigLike>({
        url: 'https://trusted.internal/start',
        adapter: ['xhr', 'http', 'fetch'],
        headers: {} as Record<string, string>,
      }),
    );
    expect(defaultChainCfg.beforeRedirect).toBeTypeOf('function');
    expect(defaultChainCfg.maxRedirects).toBeUndefined();

    // Non-http adapter (or ['fetch', 'http']) cannot run beforeRedirect -> disable automatic redirects
    const fetchAdapterCfg = otelContext.with(activeCtx, () =>
      interceptor<AxiosRequestConfigLike>({
        url: 'https://trusted.internal/start',
        adapter: 'fetch',
        headers: {} as Record<string, string>,
      }),
    );
    expect(fetchAdapterCfg.maxRedirects).toBe(0);

    const fetchFirstChainCfg = otelContext.with(activeCtx, () =>
      interceptor<AxiosRequestConfigLike>({
        url: 'https://trusted.internal/start',
        adapter: ['fetch', 'http'],
        headers: {} as Record<string, string>,
      }),
    );
    expect(fetchFirstChainCfg.maxRedirects).toBe(0);
  });

  it('injectTraceHeaders supports native Fetch Headers, plain objects, and custom set()-only header objects', () => {
    const parentTraceId = '0af7651916cd43dd8448eb211c80319c';
    const parentSpanId = 'b7ad6b7169203331';
    const ctx = trace.setSpanContext(otelContext.active(), {
      traceId: parentTraceId,
      spanId: parentSpanId,
      traceFlags: 1,
    });

    const nativeHeaders: Headers = injectTraceHeaders(new Headers(), ctx);
    expect(nativeHeaders.get('traceparent')).toBe(`00-${parentTraceId}-${parentSpanId}-01`);

    const plain: Record<string, string> = injectTraceHeaders({ 'x-existing': '1' }, ctx);
    expect(plain['x-existing']).toBe('1');
    expect(plain['traceparent']).toBe(`00-${parentTraceId}-${parentSpanId}-01`);

    class AxiosHeadersLike {
      readonly map = new Map<string, string>();
      set(name: string, value: string): this {
        this.map.set(name.toLowerCase(), value);
        return this;
      }
    }
    const axiosLike: AxiosHeadersLike = injectTraceHeaders(new AxiosHeadersLike(), ctx);
    expect(axiosLike.map.get('traceparent')).toBe(`00-${parentTraceId}-${parentSpanId}-01`);
  });
});
