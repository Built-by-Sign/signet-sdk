import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { configFromEnv, parseDSN } from '../src/config.js';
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

  it('supports mTLS client credentials with system CA when CA env var is omitted', () => {
    const fileCfg = configFromEnv(
      { serviceName: 'mtls-system-ca-file' },
      {
        OTEL_ENDPOINT: 'grpcs://collector.internal:4317',
        OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE: certFixture.certFile,
        OTEL_EXPORTER_OTLP_CLIENT_KEY: certFixture.keyFile,
      },
    );
    expect(fileCfg.otlpTls?.ca).toBeUndefined();
    expect(fileCfg.otlpTls?.cert).toBeInstanceOf(Buffer);
    expect(fileCfg.otlpTls?.key).toBeInstanceOf(Buffer);

    const inlineCfg = configFromEnv(
      { serviceName: 'mtls-system-ca-inline' },
      {
        OTEL_ENDPOINT: 'https://collector.internal:4318',
        SIGNET_OTLP_CLIENT_CERT: certFixture.certPem.toString('utf8'),
        SIGNET_OTLP_CLIENT_KEY: certFixture.keyPem.toString('utf8'),
      },
    );
    expect(inlineCfg.otlpTls?.ca).toBeUndefined();
    expect(inlineCfg.otlpTls?.cert).toBeInstanceOf(Buffer);
    expect(inlineCfg.otlpTls?.key).toBeInstanceOf(Buffer);
  });

  it('parses SIGNET_DSN across public HTTPS, self-signed insecure, custom header, and plaintext agent modes', () => {
    // 1. Public HTTPS with Bearer token (system CA)
    const pub = parseDSN('https://sk-live-123@otlp.signet.xyz/otlp?env=production&namespace=payments&sample=0.5&log_level=warn');
    expect(pub.otlpEndpoint).toBe('https://otlp.signet.xyz/otlp');
    expect(pub.otlpHeaders).toEqual({ Authorization: 'Bearer sk-live-123' });
    expect(pub.otlpTls).toBeUndefined();
    expect(pub.environment).toBe('production');
    expect(pub.namespace).toBe('payments');
    expect(pub.sampleRatio).toBe(0.5);
    expect(pub.logLevel).toBe('warn');

    // 2. Internal self-signed HTTPS with insecure=1
    const internal = parseDSN('https://sk-internal@10.0.1.5:4318?insecure=1&env=staging');
    expect(internal.otlpEndpoint).toBe('https://10.0.1.5:4318');
    expect(internal.otlpHeaders).toEqual({ Authorization: 'Bearer sk-internal' });
    expect(internal.otlpTls).toEqual({ minVersion: 'TLSv1.2', rejectUnauthorized: false });
    expect(internal.environment).toBe('staging');

    // 3. Custom auth header via header:value@host
    const customHeader = parseDSN('https://x-api-key:my-secret@otlp.signet.xyz');
    expect(customHeader.otlpEndpoint).toBe('https://otlp.signet.xyz');
    expect(customHeader.otlpHeaders).toEqual({ 'x-api-key': 'my-secret' });

    // 4. Local plaintext Agent with logs=0
    const agent = parseDSN('http://127.0.0.1:14318?env=staging&logs=0&metrics=1&traces=1');
    expect(agent.otlpEndpoint).toBe('http://127.0.0.1:14318');
    expect(agent.otlpHeaders).toBeUndefined();
    expect(agent.otlpTls).toBeUndefined();
    expect(agent.loggingEnabled).toBe(false);
    expect(agent.metricsEnabled).toBe(true);
    expect(agent.tracingEnabled).toBe(true);

    // 5. Base64url CA inside DSN
    const b64urlCa = certFixture.certPem
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    const withCa = parseDSN(`grpcs://tok@collector.internal:4317?ca=${b64urlCa}`);
    expect(withCa.otlpEndpoint).toBe('grpcs://collector.internal:4317');
    expect(withCa.otlpTls?.ca).toBeInstanceOf(Buffer);
  });

  it('integrates SIGNET_DSN into configFromEnv and rejects invalid DSNs without leaking secrets', () => {
    const cfg = configFromEnv(
      { serviceName: 'dsn-svc' },
      {
        SIGNET_DSN: 'https://secret-tok@10.0.1.5:4318?insecure=1&env=staging&namespace=billing&logs=0',
      },
    );
    expect(cfg.otlpEndpoint).toBe('https://10.0.1.5:4318');
    expect(cfg.otlpHeaders).toEqual({ Authorization: 'Bearer secret-tok' });
    expect(cfg.otlpTls).toEqual({ minVersion: 'TLSv1.2', rejectUnauthorized: false });
    expect(cfg.environment).toBe('staging');
    expect(cfg.namespace).toBe('billing');
    expect(cfg.logging?.enabled).toBe(false);
    expect(cfg.metrics?.enabled).toBe(true);
    expect(cfg.tracing?.enabled).toBe(true);

    // Explicit env vars override DSN query settings
    const overridden = configFromEnv(
      { serviceName: 'dsn-override' },
      {
        SIGNET_DSN: 'https://dsn-tok@otlp.signet.xyz?env=staging&namespace=from-dsn&logs=0',
        OTEL_ENVIRONMENT: 'production',
        POD_NAMESPACE: 'from-pod-env',
        SIGNET_LOGGING_ENABLED: 'true',
        SIGNET_OTLP_API_KEY: 'override-tok',
      },
    );
    expect(overridden.environment).toBe('production');
    expect(overridden.namespace).toBe('from-pod-env');
    expect(overridden.logging?.enabled).toBe(true);
    expect(overridden.otlpHeaders).toEqual({ Authorization: 'Bearer override-tok' });

    // Unsupported parameter (e.g. ns) or TLS param on plaintext fails without leaking token
    let errMsg = '';
    try {
      parseDSN('https://super-secret-token@otlp.signet.xyz?ns=prod');
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain('unsupported DSN parameter "ns"');
    expect(errMsg).not.toContain('super-secret-token');

    expect(() => parseDSN('http://127.0.0.1:14318?insecure=1')).toThrow(/https:\/\/ or grpcs:\/\//);
    expect(() => parseDSN('grpc://tok@collector:4317/bad/path')).toThrow(/must not contain a path/);
  });

  it('loads inline PEM, escaped single-line PEM, and base64 PEM from SIGNET_OTLP_* env vars', () => {
    const rawCert = certFixture.certPem.toString('utf8');
    const rawKey = certFixture.keyPem.toString('utf8');
    const escapedCert = rawCert.replace(/\r?\n/g, '\\n');
    const escapedKey = rawKey.replace(/\r?\n/g, '\\n');
    const base64Cert = Buffer.from(rawCert, 'utf8').toString('base64');
    const base64Key = Buffer.from(rawKey, 'utf8').toString('base64');

    const rawCfg = configFromEnv(
      { serviceName: 'inline-raw' },
      {
        OTEL_ENDPOINT: 'https://collector.internal:4318',
        SIGNET_OTLP_CA_CERT: rawCert,
      },
    );
    expect(rawCfg.otlpTls?.ca).toBeInstanceOf(Buffer);
    expect(rawCfg.otlpTls?.cert).toBeUndefined();
    expect(rawCfg.otlpTls?.key).toBeUndefined();

    const escapedCfg = configFromEnv(
      { serviceName: 'inline-escaped' },
      {
        OTEL_ENDPOINT: 'grpcs://collector.internal:4317',
        SIGNET_OTLP_CA_CERT: escapedCert,
        SIGNET_OTLP_CLIENT_CERT: escapedCert,
        SIGNET_OTLP_CLIENT_KEY: escapedKey,
      },
    );
    expect((escapedCfg.otlpTls?.ca as Buffer).toString('utf8')).toContain('-----BEGIN CERTIFICATE-----\n');
    expect(escapedCfg.otlpTls?.cert).toBeInstanceOf(Buffer);
    expect(escapedCfg.otlpTls?.key).toBeInstanceOf(Buffer);

    const base64Cfg = configFromEnv(
      { serviceName: 'inline-b64' },
      {
        OTEL_ENDPOINT: 'https://collector.internal:4318',
        SIGNET_OTLP_CA_CERT: base64Cert,
        SIGNET_OTLP_CLIENT_CERT: base64Cert,
        SIGNET_OTLP_CLIENT_KEY: base64Key,
      },
    );
    expect((base64Cfg.otlpTls?.ca as Buffer).toString('utf8')).toContain('-----BEGIN CERTIFICATE-----');
    expect(base64Cfg.otlpTls?.cert).toBeInstanceOf(Buffer);
    expect(base64Cfg.otlpTls?.key).toBeInstanceOf(Buffer);
  });

  it('prefers inline SIGNET_OTLP_* env vars over file paths and allows mixed CA file + inline mTLS', () => {
    const rawCert = certFixture.certPem.toString('utf8');
    const rawKey = certFixture.keyPem.toString('utf8');

    // Inline CA wins over a non-existent file path
    const inlineWins = configFromEnv(
      { serviceName: 'inline-precedence' },
      {
        OTEL_ENDPOINT: 'https://collector.internal:4318',
        SIGNET_OTLP_CA_CERT: rawCert,
        OTEL_EXPORTER_OTLP_CERTIFICATE: '/nonexistent/ca.crt',
      },
    );
    expect(inlineWins.otlpTls?.ca).toBeInstanceOf(Buffer);

    // Mixed: CA from file + client cert/key from inline env
    const mixed = configFromEnv(
      { serviceName: 'mixed-tls' },
      {
        OTEL_ENDPOINT: 'https://collector.internal:4318',
        OTEL_EXPORTER_OTLP_CERTIFICATE: certFixture.certFile,
        SIGNET_OTLP_CLIENT_CERT: Buffer.from(rawCert, 'utf8').toString('base64'),
        SIGNET_OTLP_CLIENT_KEY: Buffer.from(rawKey, 'utf8').toString('base64'),
      },
    );
    expect(mixed.otlpTls?.ca).toBeInstanceOf(Buffer);
    expect(mixed.otlpTls?.cert).toBeInstanceOf(Buffer);
    expect(mixed.otlpTls?.key).toBeInstanceOf(Buffer);
  });

  it('rejects unpaired client TLS credentials without leaking private key contents', () => {
    const rawCert = certFixture.certPem.toString('utf8');
    const fakeSecretKey = '-----BEGIN PRIVATE KEY-----\nSUPER_SECRET_KEY_MATERIAL\n-----END PRIVATE KEY-----';

    expect(() =>
      configFromEnv(
        { serviceName: 'unpaired-mtls' },
        {
          OTEL_ENDPOINT: 'https://collector.internal:4318',
          SIGNET_OTLP_CA_CERT: rawCert,
          SIGNET_OTLP_CLIENT_CERT: rawCert,
        },
      ),
    ).toThrow(/supplied together/);

    let errMsg = '';
    try {
      configFromEnv(
        { serviceName: 'invalid-key' },
        {
          OTEL_ENDPOINT: 'https://collector.internal:4318',
          SIGNET_OTLP_CA_CERT: rawCert,
          SIGNET_OTLP_CLIENT_CERT: rawCert,
          SIGNET_OTLP_CLIENT_KEY: fakeSecretKey,
        },
      );
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain('invalid OTLP TLS client certificate or key');
    expect(errMsg).not.toContain('SUPER_SECRET_KEY_MATERIAL');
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
