import { hostname } from 'node:os';
import { defaultResource, resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import type { SignetConfig } from './config.js';

const ATTR_SERVICE_INSTANCE_ID = 'service.instance.id';
const ATTR_DEPLOYMENT_ENVIRONMENT_NAME = 'deployment.environment.name';
const ATTR_PROCESS_PID = 'process.pid';

/**
 * Builds an OTel Resource with Signet standard service identity attributes.
 * Includes telemetry.sdk.* from defaultResource() plus process.pid.
 */
export function buildResource(cfg: Pick<
  SignetConfig,
  'serviceName' | 'serviceVersion' | 'instanceId' | 'environment'
>): Resource {
  const instanceId = cfg.instanceId || hostname();

  const attrs: Record<string, string | number> = {
    [ATTR_SERVICE_NAME]: cfg.serviceName,
    [ATTR_SERVICE_INSTANCE_ID]: instanceId,
    [ATTR_PROCESS_PID]: process.pid,
  };

  if (cfg.serviceVersion) {
    attrs[ATTR_SERVICE_VERSION] = cfg.serviceVersion;
  }
  if (cfg.environment) {
    attrs[ATTR_DEPLOYMENT_ENVIRONMENT_NAME] = cfg.environment;
  }

  return defaultResource().merge(resourceFromAttributes(attrs));
}
