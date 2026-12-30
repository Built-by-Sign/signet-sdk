import { describe, expect, it } from 'vitest';
import { buildResource } from '../src/resource.js';

describe('resource', () => {
  it('sets Signet standard service attributes without deprecated deployment.environment', () => {
    const resource = buildResource({
      serviceName: 'test-svc',
      serviceVersion: '1.2.3',
      instanceId: 'node-1',
      environment: 'staging',
    });

    expect(resource.attributes['service.name']).toBe('test-svc');
    expect(resource.attributes['service.version']).toBe('1.2.3');
    expect(resource.attributes['service.instance.id']).toBe('node-1');
    expect(resource.attributes['deployment.environment.name']).toBe('staging');
    expect(resource.attributes['deployment.environment']).toBeUndefined();
    expect(resource.attributes['process.pid']).toBe(process.pid);
    expect(resource.attributes['telemetry.sdk.language']).toBe('nodejs');
  });

  it('defaults service.instance.id to hostname when omitted', () => {
    const resource = buildResource({ serviceName: 'test-svc' });
    expect(typeof resource.attributes['service.instance.id']).toBe('string');
    expect((resource.attributes['service.instance.id'] as string).length).toBeGreaterThan(0);
  });

  it('ignores prototype-polluting keys in OTEL_RESOURCE_ATTRIBUTES', () => {
    const resource = buildResource(
      { serviceName: 'test-svc' },
      { OTEL_RESOURCE_ATTRIBUTES: '__proto__=polluted,constructor=bad,prototype=bad,cloud.region=ap-sg' },
    );
    expect(resource.attributes['cloud.region']).toBe('ap-sg');
    expect(Object.prototype.hasOwnProperty.call(resource.attributes, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(resource.attributes, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(resource.attributes, 'prototype')).toBe(false);
  });
});
