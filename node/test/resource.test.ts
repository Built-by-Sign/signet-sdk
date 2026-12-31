import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildResource } from '../src/resource.js';

describe('resource', () => {
  it('sets Signet standard service attributes without deprecated deployment.environment', () => {
    const resource = buildResource({
      serviceName: 'test-svc',
      serviceVersion: '1.2.3',
      instanceId: 'node-1',
      environment: 'staging',
    }, {}, '');

    expect(resource.attributes['service.name']).toBe('test-svc');
    expect(resource.attributes['service.version']).toBe('1.2.3');
    expect(resource.attributes['service.instance.id']).toBe('node-1');
    expect(resource.attributes['deployment.environment.name']).toBe('staging');
    expect(resource.attributes['deployment.environment']).toBeUndefined();
    expect(resource.attributes['host.name']).toBe(hostname());
    expect(resource.attributes['process.pid']).toBe(process.pid);
    expect(resource.attributes['telemetry.sdk.language']).toBe('nodejs');
  });

  it('allows overriding default host.name via OTEL_RESOURCE_ATTRIBUTES and resourceAttributes', () => {
    const envRes = buildResource(
      { serviceName: 'test-svc' },
      { OTEL_RESOURCE_ATTRIBUTES: 'host.name=from-otel-host' },
      '',
    );
    expect(envRes.attributes['host.name']).toBe('from-otel-host');

    const explicitRes = buildResource(
      { serviceName: 'test-svc', resourceAttributes: { 'host.name': 'explicit-host' } },
      { OTEL_RESOURCE_ATTRIBUTES: 'host.name=from-otel-host' },
      '',
    );
    expect(explicitRes.attributes['host.name']).toBe('explicit-host');
  });

  it('defaults service.instance.id to hostname when omitted', () => {
    const resource = buildResource({ serviceName: 'test-svc' }, {}, '');
    expect(typeof resource.attributes['service.instance.id']).toBe('string');
    expect((resource.attributes['service.instance.id'] as string).length).toBeGreaterThan(0);
  });

  it('ignores prototype-polluting keys in OTEL_RESOURCE_ATTRIBUTES', () => {
    const resource = buildResource(
      { serviceName: 'test-svc' },
      { OTEL_RESOURCE_ATTRIBUTES: '__proto__=polluted,constructor=bad,prototype=bad,cloud.region=ap-sg' },
      '',
    );
    expect(resource.attributes['cloud.region']).toBe('ap-sg');
    expect(Object.prototype.hasOwnProperty.call(resource.attributes, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(resource.attributes, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(resource.attributes, 'prototype')).toBe(false);
  });

  it('auto-detects k8s.namespace.name and pod hostname from ServiceAccount file with lower precedence than env/explicit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'signet-k8s-sa-'));
    const saFile = join(dir, 'namespace');
    writeFileSync(saFile, 'signet-prod\n', 'utf8');
    try {
      const autoRes = buildResource({ serviceName: 'test-svc' }, {}, saFile);
      expect(autoRes.attributes['k8s.namespace.name']).toBe('signet-prod');
      expect(autoRes.attributes['k8s.pod.name']).toBe(hostname());

      const otelRes = buildResource(
        { serviceName: 'test-svc' },
        { OTEL_RESOURCE_ATTRIBUTES: 'k8s.namespace.name=from-otel' },
        saFile,
      );
      expect(otelRes.attributes['k8s.namespace.name']).toBe('from-otel');

      const envRes = buildResource(
        { serviceName: 'test-svc' },
        { POD_NAMESPACE: 'from-env', POD_NAME: 'explicit-pod' },
        saFile,
      );
      expect(envRes.attributes['k8s.namespace.name']).toBe('from-env');
      expect(envRes.attributes['k8s.pod.name']).toBe('explicit-pod');

      const explicitRes = buildResource(
        { serviceName: 'test-svc', namespace: 'from-config' },
        { POD_NAMESPACE: 'from-env' },
        saFile,
      );
      expect(explicitRes.attributes['k8s.namespace.name']).toBe('from-config');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
