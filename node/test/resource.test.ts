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
});
