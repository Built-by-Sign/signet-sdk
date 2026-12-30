import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { configFromEnv } from '../src/config.js';
import { buildResource } from '../src/resource.js';
import { initFromEnv } from '../src/signet.js';
import { createSelfSignedCertFixture, type SelfSignedCertFixture } from './helpers.js';

class ManualMetricReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

describe('configFromEnv & K8s resource attributes', () => {
  let certFixture: SelfSignedCertFixture;

  beforeAll(() => {
    certFixture = createSelfSignedCertFixture();
  });

  afterAll(() => {
    certFixture.cleanup();
  });

  it('defaults signals to disabled when no OTLP endpoint is configured', () => {
    const cfg = configFromEnv({ serviceName: 'dev-svc' }, {});
    expect(cfg.serviceName).toBe('dev-svc');
    expect(cfg.otlpEndpoint).toBeUndefined();
    expect(cfg.metrics?.enabled).toBe(false);
    expect(cfg.tracing?.enabled).toBe(false);
    expect(cfg.logging?.enabled).toBe(false);
  });

  it('reads Signet/OTel env vars including TLS and Bearer API key', () => {
    const cfg = configFromEnv(
      {},
      {
        OTEL_SERVICE_NAME: 'token-table-api',
        OTEL_SERVICE_VERSION: '2.1.0',
        POD_NAME: 'token-table-api-7f8d9',
        POD_NAMESPACE: 'production',
        APP_ENV: 'prod',
        OTEL_ENDPOINT: 'grpcs://collector.internal:4317',
        OTEL_EXPORTER_OTLP_CERTIFICATE: certFixture.certFile,
        SIGNET_OTLP_API_KEY: 'sk-test-token',
        SIGNET_METRICS_PUSH_INTERVAL_MS: '5000',
        SIGNET_TRACING_SAMPLE_RATIO: '0.5',
        SIGNET_LOGGING_LEVEL: 'warn',
      },
    );

    expect(cfg.serviceName).toBe('token-table-api');
    expect(cfg.serviceVersion).toBe('2.1.0');
    expect(cfg.instanceId).toBe('token-table-api-7f8d9');
    expect(cfg.namespace).toBe('production');
    expect(cfg.environment).toBe('prod');
    expect(cfg.otlpEndpoint).toBe('grpcs://collector.internal:4317');
    expect(cfg.otlpTls?.ca).toBeInstanceOf(Buffer);
    expect(cfg.otlpHeaders).toEqual({ Authorization: 'Bearer sk-test-token' });
    expect(cfg.metrics?.enabled).toBe(true);
    expect(cfg.metrics?.pushIntervalMs).toBe(5000);
    expect(cfg.tracing?.enabled).toBe(true);
    expect(cfg.tracing?.sampleRatio).toBe(0.5);
    expect(cfg.logging?.enabled).toBe(true);
    expect(cfg.logging?.level).toBe('warn');
  });

  it('allows per-signal env toggles and programmatic overrides', () => {
    const cfg = configFromEnv(
      {
        serviceName: 'override-svc',
        logging: { enabled: false },
      },
      {
        OTEL_SERVICE_NAME: 'env-svc',
        OTEL_ENDPOINT: 'http://127.0.0.1:24318',
        SIGNET_METRICS_ENABLED: 'false',
        SIGNET_TRACING_ENABLED: 'true',
      },
    );

    expect(cfg.serviceName).toBe('override-svc');
    expect(cfg.metrics?.enabled).toBe(false);
    expect(cfg.tracing?.enabled).toBe(true);
    expect(cfg.logging?.enabled).toBe(false);
  });

  it('merges OTEL_RESOURCE_ATTRIBUTES, K8s downward API env vars, and explicit overrides', () => {
    const res = buildResource(
      {
        serviceName: 'bot-backend',
        serviceVersion: '1.0.0',
        instanceId: 'pod-explicit',
        namespace: 'explicit-ns',
        resourceAttributes: { 'custom.tier': 'api' },
      },
      {
        OTEL_RESOURCE_ATTRIBUTES: 'k8s.namespace.name=from-otel,cloud.region=us-east-1',
        POD_NAMESPACE: 'from-pod-ns',
        POD_NAME: 'bot-backend-abc',
        NODE_NAME: 'node-01',
        CONTAINER_NAME: 'app',
      },
    );

    expect(res.attributes['service.name']).toBe('bot-backend');
    expect(res.attributes['service.instance.id']).toBe('pod-explicit');
    expect(res.attributes['k8s.namespace.name']).toBe('explicit-ns');
    expect(res.attributes['k8s.pod.name']).toBe('bot-backend-abc');
    expect(res.attributes['k8s.node.name']).toBe('node-01');
    expect(res.attributes['k8s.container.name']).toBe('app');
    expect(res.attributes['cloud.region']).toBe('us-east-1');
    expect(res.attributes['custom.tier']).toBe('api');
  });

  it('treats empty env vars as unset and preserves fallback chain and enabled defaults', () => {
    const cfg = configFromEnv(
      {
        tracing: { enabled: undefined, sampleRatio: 0.25 },
      },
      {
        OTEL_SERVICE_NAME: '   ',
        SIGNET_SERVICE_NAME: 'fallback-svc',
        OTEL_SERVICE_VERSION: '',
        SIGNET_SERVICE_VERSION: '1.2.3',
        OTEL_ENDPOINT: '   ',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
        SIGNET_TRACING_ENABLED: '',
        SIGNET_METRICS_ENABLED: '   ',
        SIGNET_LOGGING_ENABLED: '',
      },
    );

    expect(cfg.serviceName).toBe('fallback-svc');
    expect(cfg.serviceVersion).toBe('1.2.3');
    expect(cfg.otlpEndpoint).toBe('http://127.0.0.1:4318');
    expect(cfg.tracing?.enabled).toBe(true);
    expect(cfg.tracing?.sampleRatio).toBe(0.25);
    expect(cfg.metrics?.enabled).toBe(true);
    expect(cfg.logging?.enabled).toBe(true);
  });

  it('does not overwrite env settings when overrides contain explicit undefined fields', () => {
    const cfg = configFromEnv(
      {
        serviceName: 'override-undefined-svc',
        metrics: { pushIntervalMs: undefined },
        tracing: { sampleRatio: undefined },
        logging: { level: undefined },
      },
      {
        OTEL_ENDPOINT: 'http://127.0.0.1:4318',
        SIGNET_METRICS_PUSH_INTERVAL_MS: '7500',
        SIGNET_TRACING_SAMPLE_RATIO: '0.25',
        SIGNET_LOGGING_LEVEL: 'warn',
      },
    );

    expect(cfg.metrics?.pushIntervalMs).toBe(7500);
    expect(cfg.tracing?.sampleRatio).toBe(0.25);
    expect(cfg.logging?.level).toBe('warn');
  });

  it('rejects client TLS env vars when CA certificate env var is missing', () => {
    expect(() =>
      configFromEnv(
        { serviceName: 'mtls-missing-ca' },
        {
          OTEL_ENDPOINT: 'grpcs://collector.internal:4317',
          OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE: certFixture.certFile,
          OTEL_EXPORTER_OTLP_CLIENT_KEY: certFixture.keyFile,
        },
      ),
    ).toThrow(/OTEL_EXPORTER_OTLP_CERTIFICATE/);
  });

  it('passes custom env from initFromEnv through to buildResource without leaking process.env', async () => {
    const prevPod = process.env.POD_NAME;
    const prevNode = process.env.NODE_NAME;
    process.env.POD_NAME = 'global-pod';
    process.env.NODE_NAME = 'global-node';

    const reader = new ManualMetricReader();
    const obs = initFromEnv(
      {
        serviceName: 'isolated-svc',
        metrics: { enabled: true, readers: [reader] },
      },
      {
        POD_NAME: 'custom-pod',
        NODE_NAME: 'custom-node',
      },
    );

    try {
      const collected = await reader.collect();
      expect(collected.resourceMetrics.resource.attributes['service.instance.id']).toBe('custom-pod');
      expect(collected.resourceMetrics.resource.attributes['k8s.pod.name']).toBe('custom-pod');
      expect(collected.resourceMetrics.resource.attributes['k8s.node.name']).toBe('custom-node');
    } finally {
      await obs.close();
      if (prevPod === undefined) delete process.env.POD_NAME;
      else process.env.POD_NAME = prevPod;
      if (prevNode === undefined) delete process.env.NODE_NAME;
      else process.env.NODE_NAME = prevNode;
    }
  });
});
