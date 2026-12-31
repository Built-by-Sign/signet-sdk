import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as GrpcServer, ServerCredentials } from '@grpc/grpc-js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  context as otelContext,
  logs as otelLogs,
  metrics as otelMetrics,
  propagation as otelPropagation,
  trace,
} from '@opentelemetry/api';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import {
  createJSONSink,
  HEARTBEAT_METRIC_NAME,
  init,
  type Signet,
  type SignetConfig,
} from '../src/index.js';
import { createLogger } from '../src/logging/logger.js';
import {
  createOTLPExporter,
  resolveOTLPTransport,
  withExplicitHeadersEnvIsolation,
} from '../src/otlp/transport.js';
import { registerRuntimeMetrics } from '../src/runtime/collector.js';

class ManualMetricReader extends MetricReader {
  shutdownCalls = 0;
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {
    this.shutdownCalls++;
  }
}

async function startStubOTLPServer(): Promise<{
  server: Server;
  url: string;
  requests: Array<{ path: string; headers: Record<string, string | string[] | undefined>; bytes: number }>;
}> {
  const requests: Array<{
    path: string;
    headers: Record<string, string | string[] | undefined>;
    bytes: number;
  }> = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        path: req.url ?? '',
        headers: req.headers,
        bytes: Buffer.concat(chunks).length,
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/x-protobuf');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

async function startStubOTLPGrpcServer(): Promise<{
  server: GrpcServer;
  url: string;
  requests: Array<{ service: 'traces' | 'metrics' | 'logs'; headers: Record<string, string> }>;
}> {
  const requests: Array<{
    service: 'traces' | 'metrics' | 'logs';
    headers: Record<string, string>;
  }> = [];

  const server = new GrpcServer();
  const makeUnary = (service: 'traces' | 'metrics' | 'logs') => {
    return (
      call: { metadata: { getMap: () => Record<string, string | Buffer> } },
      callback: (err: null, value: Buffer) => void,
    ) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(call.metadata.getMap())) {
        headers[k.toLowerCase()] = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
      }
      requests.push({ service, headers });
      callback(null, Buffer.alloc(0));
    };
  };

  const identity = (buf: Buffer) => buf;

  server.addService(
    {
      export: {
        path: '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
        requestStream: false,
        responseStream: false,
        requestSerialize: identity,
        requestDeserialize: identity,
        responseSerialize: identity,
        responseDeserialize: identity,
      },
    },
    { export: makeUnary('traces') },
  );
  server.addService(
    {
      export: {
        path: '/opentelemetry.proto.collector.metrics.v1.MetricsService/Export',
        requestStream: false,
        responseStream: false,
        requestSerialize: identity,
        requestDeserialize: identity,
        responseSerialize: identity,
        responseDeserialize: identity,
      },
    },
    { export: makeUnary('metrics') },
  );
  server.addService(
    {
      export: {
        path: '/opentelemetry.proto.collector.logs.v1.LogsService/Export',
        requestStream: false,
        responseStream: false,
        requestSerialize: identity,
        requestDeserialize: identity,
        responseSerialize: identity,
        responseDeserialize: identity,
      },
    },
    { export: makeUnary('logs') },
  );

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) {
        reject(err);
      } else {
        resolve(boundPort);
      }
    });
  });

  return { server, url: `grpc://127.0.0.1:${port}`, requests };
}

describe('signet.init', () => {
  const instances: Signet[] = [];
  const servers: Server[] = [];
  const grpcServers: GrpcServer[] = [];

  afterEach(async () => {
    while (instances.length > 0) {
      await instances.pop()!.close();
    }
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    while (grpcServers.length > 0) {
      const gs = grpcServers.pop()!;
      gs.forceShutdown();
    }
  });

  it('allows disabled signals and populates default instanceId', () => {
    const obs = init({ serviceName: 'disabled-svc', environment: 'testing' });
    instances.push(obs);

    expect(obs.meterProvider()).toBeUndefined();
    expect(obs.tracerProvider()).toBeUndefined();
    expect(obs.loggerProvider()).toBeUndefined();
    expect(obs.config().serviceName).toBe('disabled-svc');
    expect(obs.config().environment).toBe('testing');
    expect(obs.config().instanceId.length).toBeGreaterThan(0);
  });

  it('registers heartbeat and Node runtime metrics when metrics are enabled', async () => {
    const reader = new ManualMetricReader();
    const obs = init({
      serviceName: 'metrics-svc',
      instanceId: 'node-1',
      metrics: {
        enabled: true,
        readers: [reader],
      },
    });
    instances.push(obs);

    expect(obs.meterProvider()).toBeDefined();
    expect(obs.tracerProvider()).toBeUndefined();

    const result = await reader.collect();
    const names = new Set(
      result.resourceMetrics.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name)),
    );

    expect(names.has(HEARTBEAT_METRIC_NAME)).toBe(true);
    expect(names.has('process.runtime.nodejs.mem.heap_used')).toBe(true);
    expect(names.has('process.runtime.nodejs.mem.rss')).toBe(true);
    expect(names.has('process.runtime.nodejs.eventloop.delay.p99')).toBe(true);
    expect(names.has('process.runtime.nodejs.eventloop.utilization')).toBe(true);

    await obs.close();
    await obs.close(); // idempotent
    expect(reader.shutdownCalls).toBe(1);
  });

  it('validates invalid configs strictly', () => {
    const cases: SignetConfig[] = [
      { serviceName: '' },
      { serviceName: 'svc', otlpEndpoint: 'localhost:4317' },
      { serviceName: 'svc', otlpEndpoint: 'ftp://localhost:4317' },
      { serviceName: 'svc', tracing: { enabled: true } },
      { serviceName: 'svc', metrics: { enabled: true } },
      { serviceName: 'svc', logging: { enabled: true } },
      {
        serviceName: 'svc',
        otlpEndpoint: 'http://localhost:4318',
        logging: { enabled: true, exportIntervalMs: -1 },
      },
      {
        serviceName: 'svc',
        otlpEndpoint: 'grpc://localhost:4317',
        tracing: { enabled: true, sampleRatio: Number.NaN },
      },
      {
        serviceName: 'svc',
        otlpEndpoint: 'grpc://localhost:4317',
        tracing: { enabled: true, sampleRatio: 1.5 },
      },
      {
        serviceName: 'svc',
        otlpEndpoint: 'grpc://localhost:4317',
        tracing: { enabled: true, sampleRatio: -0.1 },
      },
      {
        serviceName: 'svc',
        otlpHeaders: { Authorization: 'Bearer secret\r\nInjected: 1' },
      },
    ];

    for (const cfg of cases) {
      expect(() => init(cfg)).toThrow();
    }
  });

  it('retains provider-resolved defaults and skips resolution for disabled signals', async () => {
    const stub = await startStubOTLPServer();
    servers.push(stub.server);

    const obs = init({
      serviceName: 'resolved-svc',
      otlpEndpoint: stub.url,
      metrics: { enabled: true },
      tracing: { enabled: true },
      logging: { enabled: true },
    });
    instances.push(obs);

    const resolved = obs.config();
    expect(resolved.metrics.pushIntervalMs).toBe(15_000);
    expect(resolved.tracing.sampleRatio).toBe(1);
    expect(resolved.tracing.batchTimeoutMs).toBe(5_000);
    expect(resolved.tracing.maxQueueSize).toBe(2048);
    expect(resolved.tracing.maxBatchSize).toBe(512);
    expect(resolved.logging.exportIntervalMs).toBe(1_000);
    expect(resolved.logging.maxQueueSize).toBe(2048);
    expect(resolved.logging.maxBatchSize).toBe(512);
    expect(resolved.logging.level).toBe('info');

    const disabled = init({
      serviceName: 'disabled-skip',
      metrics: { pushIntervalMs: -1 },
      tracing: { sampleRatio: Number.NaN, batchTimeoutMs: -1 },
      logging: { exportIntervalMs: -1, maxBatchSize: -1 },
    });
    instances.push(disabled);
    expect(disabled.config().metrics.pushIntervalMs).toBe(-1);
    expect(Number.isNaN(disabled.config().tracing.sampleRatio)).toBe(true);
  });

  it('withLogging enriches local JSON logs with service and trace context, and exports OTLP logs', async () => {
    const stub = await startStubOTLPServer();
    servers.push(stub.server);

    // Disabled OTLP logging requires a local sink.
    const localOnlyObs = init({
      serviceName: 'local-svc',
      serviceVersion: '1.0.0',
      instanceId: 'host-a',
      environment: 'dev',
    });
    instances.push(localOnlyObs);
    expect(() => localOnlyObs.withLogging()).toThrow();

    // Enabled OTLP logging supports both OTLP-only and dual (local + OTLP) modes.
    const obs = init({
      serviceName: 'pay-svc',
      serviceVersion: '2.0.0',
      instanceId: 'task-9',
      environment: 'prod',
      namespace: 'payments',
      otlpEndpoint: stub.url,
      otlpHeaders: { Authorization: 'Bearer test-key' },
      logging: { enabled: true, level: 'info' },
      tracing: { enabled: true },
    });
    instances.push(obs);

    expect(obs.loggerProvider()).toBeDefined();
    expect(otelLogs.getLoggerProvider()).toBe(obs.loggerProvider());

    const lines: string[] = [];
    const dualLogger = obs.withLogging(
      createJSONSink({
        level: 'debug',
        write: (line) => lines.push(line),
      }),
    );

    const spanCtx = {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: 1,
    };
    const ctx = trace.setSpanContext(otelContext.active(), spanCtx);

    otelContext.with(ctx, () => {
      dualLogger.info('dual-msg', { amount: 99 });
    });
    dualLogger.warn('no-trace-msg');

    // OTLP-only mode (no local sink)
    const otlpOnlyLogger = obs.withLogging();
    otlpOnlyLogger.debug('dropped-debug');
    otlpOnlyLogger.info('otlp-only-msg', { step: 'charge' });

    await obs.loggerProvider()!.forceFlush();

    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first['msg']).toBe('dual-msg');
    expect(first['service.name']).toBe('pay-svc');
    expect(first['service.version']).toBe('2.0.0');
    expect(first['service.id']).toBe('task-9');
    expect(first['deployment.environment.name']).toBe('prod');
    expect(first['k8s.namespace.name']).toBe('payments');
    expect(first['trace.id']).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(first['span.id']).toBe('b7ad6b7169203331');
    expect(first['amount']).toBe(99);

    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(second['trace.id']).toBeUndefined();
    expect(second['span.id']).toBeUndefined();

    const logRequests = stub.requests.filter((r) => r.path === '/v1/logs');
    expect(logRequests.length).toBeGreaterThanOrEqual(1);
    expect(logRequests[0]!.headers['authorization']).toBe('Bearer test-key');
    expect(logRequests[0]!.bytes).toBeGreaterThan(0);
  });

  it('createJSONSink handles circular references, BigInt, and protects reserved log fields', () => {
    const obs = init({
      serviceName: 'safe-log-svc',
      serviceVersion: '1.0.0',
      instanceId: 'inst-1',
    });
    instances.push(obs);

    const lines: string[] = [];
    const logger = obs.withLogging(createJSONSink({ write: (line) => lines.push(line) }));

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const cause = new Error('root cause');
    const err = Object.assign(new Error('outer failure', { cause }), { code: 'E_FAIL' });

    expect(() =>
      logger.info('real message', {
        circular,
        amount: 9007199254740993n,
        error: err,
        msg: 'fake',
        level: 'FAKE',
        ts: '1970-01-01T00:00:00.000Z',
        'service.name': 'hijacked',
      }),
    ).not.toThrow();

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed['msg']).toBe('real message');
    expect(parsed['level']).toBe('INFO');
    expect(parsed['service.name']).toBe('safe-log-svc');
    expect(parsed['ts']).not.toBe('1970-01-01T00:00:00.000Z');
    expect(parsed['amount']).toBe('9007199254740993');
    expect((parsed['circular'] as Record<string, unknown>)['self']).toBe('[Circular]');
    const parsedErr = parsed['error'] as Record<string, unknown>;
    expect(parsedErr['code']).toBe('E_FAIL');
    expect((parsedErr['cause'] as Record<string, unknown>)['message']).toBe('root cause');
  });

  it('skips attribute serialization when log level is below both sink and OTLP thresholds, and deduplicates OTLP exception stack', () => {
    let getterCalls = 0;
    const expensivePayload = {
      get secret() {
        getterCalls++;
        return 'computed';
      },
    };

    const emittedOtlp: Array<{
      attributes?: Record<string, unknown>;
      exception?: unknown;
    }> = [];

    const lines: string[] = [];
    const obs = init({
      serviceName: 'perf-log-svc',
      serviceVersion: '1.0.0',
      instanceId: 'inst-2',
    });
    instances.push(obs);

    const sink = createJSONSink({ level: 'info', write: (line) => lines.push(line) });
    const logger = obs.withLogging(sink);
    logger.debug('dropped debug message', expensivePayload);
    expect(getterCalls).toBe(0);
    expect(lines).toHaveLength(0);

    // Verify OTLP emit passes exception separately without duplicating `error` object in attributes
    const directLogger = createLogger({
      identity: { serviceName: 'perf-log-svc', instanceId: 'inst-2' },
      sink,
      loggerProvider: {
        getLogger: () => ({
          enabled: () => true,
          emit: (record) => {
            emittedOtlp.push({
              attributes: record.attributes as Record<string, unknown> | undefined,
              exception: record.exception,
            });
          },
        }),
      },
      otlpLevel: 'info',
    });

    const boom = new Error('boom');
    directLogger.error('op failed', { error: boom, op: 'charge' });

    expect(lines).toHaveLength(1);
    const localRecord = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect((localRecord['error'] as Record<string, unknown>)['message']).toBe('boom');
    expect(emittedOtlp).toHaveLength(1);
    expect(emittedOtlp[0]!.exception).toBe(boom);
    expect(emittedOtlp[0]!.attributes?.['error']).toBeUndefined();
    expect(emittedOtlp[0]!.attributes?.['op']).toBe('charge');
  });

  it('bounds log attribute recursion depth and catches throwing getters without aborting callers', () => {
    const obs = init({
      serviceName: 'resilient-log-svc',
      instanceId: 'inst-3',
    });
    instances.push(obs);

    const lines: string[] = [];
    const logger = obs.withLogging(createJSONSink({ write: (line) => lines.push(line) }));

    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 64; i++) {
      deep = { nested: deep };
    }
    const hostile = {
      ok: 1,
      get boom() {
        throw new Error('getter exploded');
      },
    };

    expect(() => logger.info('resilient', { deep, hostile })).not.toThrow();
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect((parsed['hostile'] as Record<string, unknown>)['ok']).toBe(1);
    expect((parsed['hostile'] as Record<string, unknown>)['boom']).toBe('[Unserializable]');
    expect(lines[0]).toContain('[MaxDepth]');
  });

  it('isolates OTEL_EXPORTER_OTLP_*_HEADERS across HTTP and gRPC for traces, metrics, and logs (inherit, clear, replace, and restore on error)', async () => {
    const httpStub = await startStubOTLPServer();
    servers.push(httpStub.server);
    const grpcStub = await startStubOTLPGrpcServer();
    grpcServers.push(grpcStub.server);

    const envKeys = [
      'OTEL_EXPORTER_OTLP_HEADERS',
      'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
      'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
      'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const key of envKeys) {
      savedEnv.set(key, process.env[key]);
    }

    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer%20env-secret,X-Env-Leak=1';
    process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = 'X-Traces-Env=t1';
    process.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS = 'X-Metrics-Env=m1';
    process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS = 'X-Logs-Env=l1';

    const emitAllSignals = async (obs: Signet) => {
      const span = obs.tracerProvider()!.getTracer('hdr-test').startSpan('hdr-span');
      span.end();
      obs.meterProvider()!.getMeter('hdr-test').createCounter('hdr.counter').add(1);
      obs.withLogging().info('hdr-log');
      await Promise.all([
        obs.tracerProvider()!.forceFlush(),
        obs.meterProvider()!.forceFlush(),
        obs.loggerProvider()!.forceFlush(),
      ]);
    };

    try {
      // --- HTTP: inherit, clear ({}), replace ---
      const httpModes: Array<{
        name: string;
        otlpHeaders: Record<string, string> | undefined;
        expectAuth: string | undefined;
        expectEnvLeak: string | undefined;
        expectSignalEnv: { traces?: string; metrics?: string; logs?: string };
      }> = [
        {
          name: 'http-inherit',
          otlpHeaders: undefined,
          expectAuth: 'Bearer env-secret',
          expectEnvLeak: '1',
          expectSignalEnv: { traces: 't1', metrics: 'm1', logs: 'l1' },
        },
        {
          name: 'http-clear',
          otlpHeaders: {},
          expectAuth: undefined,
          expectEnvLeak: undefined,
          expectSignalEnv: {},
        },
        {
          name: 'http-replace',
          otlpHeaders: { Authorization: 'Bearer explicit-http' },
          expectAuth: 'Bearer explicit-http',
          expectEnvLeak: undefined,
          expectSignalEnv: {},
        },
      ];

      for (const mode of httpModes) {
        const startIdx = httpStub.requests.length;
        const obs = init({
          serviceName: mode.name,
          otlpEndpoint: httpStub.url,
          ...(mode.otlpHeaders !== undefined ? { otlpHeaders: mode.otlpHeaders } : {}),
          tracing: { enabled: true },
          metrics: { enabled: true },
          logging: { enabled: true },
        });
        instances.push(obs);
        await emitAllSignals(obs);

        const batch = httpStub.requests.slice(startIdx);
        const traceReq = batch.find((r) => r.path === '/v1/traces');
        const metricReq = batch.find((r) => r.path === '/v1/metrics');
        const logReq = batch.find((r) => r.path === '/v1/logs');
        expect(traceReq, `${mode.name} traces`).toBeDefined();
        expect(metricReq, `${mode.name} metrics`).toBeDefined();
        expect(logReq, `${mode.name} logs`).toBeDefined();

        for (const [sig, req, sigHeader] of [
          ['traces', traceReq!, 'x-traces-env'],
          ['metrics', metricReq!, 'x-metrics-env'],
          ['logs', logReq!, 'x-logs-env'],
        ] as const) {
          expect(req.headers['authorization'], `${mode.name} ${sig} auth`).toBe(mode.expectAuth);
          expect(req.headers['x-env-leak'], `${mode.name} ${sig} env-leak`).toBe(mode.expectEnvLeak);
          expect(req.headers[sigHeader], `${mode.name} ${sig} signal-env`).toBe(
            mode.expectSignalEnv[sig],
          );
        }
      }

      // --- gRPC: inherit, clear ({}), replace ---
      const grpcModes: Array<{
        name: string;
        otlpHeaders: Record<string, string> | undefined;
        expectAuth: string | undefined;
        expectEnvLeak: string | undefined;
        expectSignalEnv: { traces?: string; metrics?: string; logs?: string };
      }> = [
        {
          name: 'grpc-inherit',
          otlpHeaders: undefined,
          expectAuth: 'Bearer env-secret',
          expectEnvLeak: '1',
          expectSignalEnv: { traces: 't1', metrics: 'm1', logs: 'l1' },
        },
        {
          name: 'grpc-clear',
          otlpHeaders: {},
          expectAuth: undefined,
          expectEnvLeak: undefined,
          expectSignalEnv: {},
        },
        {
          name: 'grpc-replace',
          otlpHeaders: { Authorization: 'Bearer explicit-grpc' },
          expectAuth: 'Bearer explicit-grpc',
          expectEnvLeak: undefined,
          expectSignalEnv: {},
        },
      ];

      for (const mode of grpcModes) {
        const startIdx = grpcStub.requests.length;
        const obs = init({
          serviceName: mode.name,
          otlpEndpoint: grpcStub.url,
          ...(mode.otlpHeaders !== undefined ? { otlpHeaders: mode.otlpHeaders } : {}),
          tracing: { enabled: true },
          metrics: { enabled: true },
          logging: { enabled: true },
        });
        instances.push(obs);
        await emitAllSignals(obs);

        const batch = grpcStub.requests.slice(startIdx);
        const traceReq = batch.find((r) => r.service === 'traces');
        const metricReq = batch.find((r) => r.service === 'metrics');
        const logReq = batch.find((r) => r.service === 'logs');
        expect(traceReq, `${mode.name} traces`).toBeDefined();
        expect(metricReq, `${mode.name} metrics`).toBeDefined();
        expect(logReq, `${mode.name} logs`).toBeDefined();

        for (const [sig, req, sigHeader] of [
          ['traces', traceReq!, 'x-traces-env'],
          ['metrics', metricReq!, 'x-metrics-env'],
          ['logs', logReq!, 'x-logs-env'],
        ] as const) {
          expect(req.headers['authorization'], `${mode.name} ${sig} auth`).toBe(mode.expectAuth);
          expect(req.headers['x-env-leak'], `${mode.name} ${sig} env-leak`).toBe(mode.expectEnvLeak);
          expect(req.headers[sigHeader], `${mode.name} ${sig} signal-env`).toBe(
            mode.expectSignalEnv[sig],
          );
        }
      }

      // --- Construction failure must restore all env vars ---
      const transport = resolveOTLPTransport(httpStub.url, {});
      expect(() =>
        createOTLPExporter({ envName: 'TRACES', httpPath: '/v1/traces' }, transport, {
          http: () => {
            expect(process.env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
            expect(process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS).toBeUndefined();
            throw new Error('exporter boom');
          },
          grpc: () => {
            throw new Error('unexpected grpc');
          },
        }),
      ).toThrow('exporter boom');

      expect(() =>
        withExplicitHeadersEnvIsolation(true, 'LOGS', () => {
          expect(process.env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
          expect(process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBeUndefined();
          throw new Error('factory boom');
        }),
      ).toThrow('factory boom');

      expect(process.env.OTEL_EXPORTER_OTLP_HEADERS).toBe(
        'Authorization=Bearer%20env-secret,X-Env-Leak=1',
      );
      expect(process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS).toBe('X-Traces-Env=t1');
      expect(process.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe('X-Metrics-Env=m1');
      expect(process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe('X-Logs-Env=l1');
    } finally {
      for (const [key, value] of savedEnv.entries()) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('defaults global propagator to tracecontext-only and supports ignoreRemoteParentSampling', async () => {
    const stub = await startStubOTLPServer();
    servers.push(stub.server);

    const obs = init({
      serviceName: 'sampling-guard-svc',
      otlpEndpoint: stub.url,
      tracing: {
        enabled: true,
        sampleRatio: 0.0001,
        ignoreRemoteParentSampling: true,
      },
    });
    instances.push(obs);

    expect(obs.config().tracing.ignoreRemoteParentSampling).toBe(true);
    expect(obs.config().tracing.propagateBaggage).toBe(false);

    // Default global propagator must not extract untrusted baggage
    const { extractTraceContext } = await import('../src/tracing/propagation.js');
    const { propagation } = await import('@opentelemetry/api');
    const extracted = extractTraceContext({
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      baggage: 'tenant=evil',
    });
    expect(propagation.getBaggage(extracted)).toBeUndefined();

    // With sampleRatio=0.0001 and ignoreRemoteParentSampling=true, remote sampled parents with
    // high-accumulation trace IDs must not be forced into sampling.
    const tracer = obs.tracerProvider()!.getTracer('sampling-guard-svc');
    let sampledCount = 0;
    for (let i = 0; i < 50; i++) {
      const suffix = (i + 1).toString(16).padStart(8, '0');
      const traceId = `ffffffff0000000000000000${suffix}`;
      const remoteCtx = trace.setSpanContext(otelContext.active(), {
        traceId,
        spanId: 'b7ad6b7169203331',
        traceFlags: 1,
        isRemote: true,
      });
      const span = tracer.startSpan('remote-op', undefined, remoteCtx);
      if (span.isRecording()) {
        sampledCount++;
      }
      span.end();
    }
    expect(sampledCount).toBe(0);
  });

  it('preserves early-acquired tracers, respects existing third-party providers, supports replaceGlobalProviders, and cleans up owned globals on close()', async () => {
    const stub = await startStubOTLPServer();
    servers.push(stub.server);

    // Ensure clean global state before testing first-time init
    trace.disable();
    otelMetrics.disable();
    otelLogs.disable();
    otelPropagation.disable();

    // 1. Module-level tracer acquired BEFORE init() must start recording after init()
    const earlyTracer = trace.getTracer('early-module');
    const obs1 = init({
      serviceName: 'global-own-1',
      otlpEndpoint: stub.url,
      tracing: { enabled: true, sampleRatio: 1 },
      metrics: { enabled: true },
      logging: { enabled: true },
    });
    instances.push(obs1);

    const earlySpan = earlyTracer.startSpan('early-op');
    expect(earlySpan.isRecording()).toBe(true);
    earlySpan.end();

    // 2. Second init without replaceGlobalProviders must NOT overwrite obs1's global providers
    const obs2 = init({
      serviceName: 'global-own-2',
      otlpEndpoint: stub.url,
      tracing: { enabled: true, sampleRatio: 1 },
      metrics: { enabled: true },
      logging: { enabled: true },
    });
    instances.push(obs2);

    expect(otelMetrics.getMeterProvider()).toBe(obs1.meterProvider());
    expect(otelLogs.getLoggerProvider()).toBe(obs1.loggerProvider());

    // Closing obs2 (which did not own globals) must NOT tear down obs1's globals
    await obs2.close();
    expect(otelMetrics.getMeterProvider()).toBe(obs1.meterProvider());
    expect(otelLogs.getLoggerProvider()).toBe(obs1.loggerProvider());

    // 3. Explicit replaceGlobalProviders: true replaces obs1's globals
    const obs3 = init({
      serviceName: 'global-own-3',
      otlpEndpoint: stub.url,
      replaceGlobalProviders: true,
      tracing: { enabled: true, sampleRatio: 1 },
      metrics: { enabled: true },
      logging: { enabled: true },
    });
    instances.push(obs3);
    expect(otelMetrics.getMeterProvider()).toBe(obs3.meterProvider());
    expect(otelLogs.getLoggerProvider()).toBe(obs3.loggerProvider());

    // Closing obs1 (no longer the global owner) must NOT tear down obs3's globals
    await obs1.close();
    expect(otelMetrics.getMeterProvider()).toBe(obs3.meterProvider());
    expect(otelLogs.getLoggerProvider()).toBe(obs3.loggerProvider());

    // Closing obs3 (the current owner) MUST clean up globals so they no longer point to closed providers
    await obs3.close();
    expect(otelMetrics.getMeterProvider()).not.toBe(obs3.meterProvider());
    expect(otelLogs.getLoggerProvider()).not.toBe(obs3.loggerProvider());
    const afterCloseDelegate = (
      trace.getTracerProvider() as { getDelegate?: () => unknown }
    ).getDelegate?.();
    expect(afterCloseDelegate).not.toBe(obs3.tracerProvider());

    // 4. Pre-existing third-party provider is preserved when replaceGlobalProviders is false
    const thirdPartyTp = new TracerProvider();
    expect(trace.setGlobalTracerProvider(thirdPartyTp)).toBe(true);
    const obs4 = init({
      serviceName: 'global-own-4',
      otlpEndpoint: stub.url,
      tracing: { enabled: true, sampleRatio: 1 },
    });
    instances.push(obs4);
    const delegateWhileObs4 = (
      trace.getTracerProvider() as { getDelegate?: () => unknown }
    ).getDelegate?.();
    expect(delegateWhileObs4).toBe(thirdPartyTp);

    await obs4.close();
    const delegateAfterObs4 = (
      trace.getTracerProvider() as { getDelegate?: () => unknown }
    ).getDelegate?.();
    expect(delegateAfterObs4).toBe(thirdPartyTp);
    await thirdPartyTp.shutdown();
    trace.disable();
  });

  it('handles custom Error subclasses with throwing name/message/stack getters in both local and OTLP logging', async () => {
    const lines: string[] = [];
    const memExp = new InMemoryLogRecordExporter();
    const lp = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter: memExp })],
    });

    try {
      const dualLogger = createLogger({
        identity: { serviceName: 'err-getter-svc', instanceId: 'i1' },
        sink: createJSONSink({ write: (line) => lines.push(line) }),
        loggerProvider: lp,
        otlpLevel: 'info',
      });

      const throwingStackErr = new Error('orig failure');
      Object.defineProperty(throwingStackErr, 'stack', {
        get() {
          throw new Error('stack getter exploded');
        },
      });
      Object.defineProperty(throwingStackErr, 'name', {
        get() {
          throw new Error('name getter exploded');
        },
      });

      expect(() => dualLogger.error('operation failed', { error: throwingStackErr })).not.toThrow();

      expect(lines).toHaveLength(1);
      const localRecord = JSON.parse(lines[0]!) as Record<string, unknown>;
      const serializedErr = localRecord['error'] as Record<string, unknown>;
      expect(serializedErr['name']).toBe('[Unserializable]');
      expect(serializedErr['message']).toBe('orig failure');
      expect(serializedErr['stack']).toBe('[Unserializable]');

      const finished = memExp.getFinishedLogRecords();
      expect(finished).toHaveLength(1);
      expect(finished[0]!.attributes['exception.message']).toBe('orig failure');
      expect(finished[0]!.attributes['exception.type']).toBe('[Unserializable]');
      expect(finished[0]!.attributes['exception.stacktrace']).toBe('[Unserializable]');
    } finally {
      await lp.shutdown();
    }
  });

  it('shares a consistent event-loop runtime snapshot across multiple MetricReaders regardless of collection order', async () => {
    const r1 = new ManualMetricReader();
    const r2 = new ManualMetricReader();
    const mp = new MeterProvider({ readers: [r1, r2] });
    const handle = registerRuntimeMetrics(mp.getMeter('runtime-multi-reader'), {
      sampleIntervalMs: 30,
    });

    try {
      // Burn CPU briefly to produce non-zero event loop delay and utilization
      const start = Date.now();
      while (Date.now() - start < 40) {
        // busy loop
      }
      // Wait for at least one periodic snapshot tick to record the window
      await new Promise((resolve) => setTimeout(resolve, 60));

      const extractEventLoop = (res: Awaited<ReturnType<ManualMetricReader['collect']>>) => {
        const out: Record<string, number> = {};
        for (const sm of res.resourceMetrics.scopeMetrics) {
          for (const m of sm.metrics) {
            if (m.descriptor.name.includes('eventloop')) {
              out[m.descriptor.name] = Number(m.dataPoints[0]?.value ?? 0);
            }
          }
        }
        return out;
      };

      const firstOrderA = extractEventLoop(await r1.collect());
      const firstOrderB = extractEventLoop(await r2.collect());
      expect(firstOrderA['process.runtime.nodejs.eventloop.delay.p99']).toBe(
        firstOrderB['process.runtime.nodejs.eventloop.delay.p99'],
      );
      expect(firstOrderA['process.runtime.nodejs.eventloop.utilization']).toBe(
        firstOrderB['process.runtime.nodejs.eventloop.utilization'],
      );

      // Reverse collection order in the same window
      const secondOrderB = extractEventLoop(await r2.collect());
      const secondOrderA = extractEventLoop(await r1.collect());
      expect(secondOrderB['process.runtime.nodejs.eventloop.delay.p99']).toBe(
        secondOrderA['process.runtime.nodejs.eventloop.delay.p99'],
      );
      expect(secondOrderB['process.runtime.nodejs.eventloop.utilization']).toBe(
        secondOrderA['process.runtime.nodejs.eventloop.utilization'],
      );
    } finally {
      handle.stop();
      await mp.shutdown();
    }
  });
});
