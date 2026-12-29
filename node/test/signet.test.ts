import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { context as otelContext, logs as otelLogs, trace } from '@opentelemetry/api';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import {
  createJSONSink,
  HEARTBEAT_METRIC_NAME,
  init,
  type Signet,
  type SignetConfig,
} from '../src/index.js';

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

describe('signet.init', () => {
  const instances: Signet[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    while (instances.length > 0) {
      await instances.pop()!.close();
    }
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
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
});
