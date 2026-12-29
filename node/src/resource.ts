import { hostname } from 'node:os';
import { defaultResource, resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import type { ResourceAttributeValue, SignetConfig } from './config.js';

const ATTR_SERVICE_INSTANCE_ID = 'service.instance.id';
const ATTR_DEPLOYMENT_ENVIRONMENT_NAME = 'deployment.environment.name';
const ATTR_PROCESS_PID = 'process.pid';
const ATTR_K8S_NAMESPACE_NAME = 'k8s.namespace.name';
const ATTR_K8S_POD_NAME = 'k8s.pod.name';
const ATTR_K8S_NODE_NAME = 'k8s.node.name';
const ATTR_K8S_CONTAINER_NAME = 'k8s.container.name';

function parseOtelResourceAttributes(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!raw) {
    return out;
  }
  for (const pair of raw.split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const rawVal = trimmed.slice(eq + 1).trim();
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

/**
 * Builds an OTel Resource with Signet standard service identity and optional
 * Kubernetes / `OTEL_RESOURCE_ATTRIBUTES` metadata.
 *
 * Precedence (highest to lowest):
 * 1. Explicit `SignetConfig` fields (`serviceName`, `instanceId`, `namespace`, ...)
 * 2. Explicit `cfg.resourceAttributes`
 * 3. Kubernetes downward-API env vars (`K8S_NAMESPACE_NAME`/`POD_NAMESPACE`,
 *    `K8S_POD_NAME`/`POD_NAME`, `K8S_NODE_NAME`/`NODE_NAME`, `K8S_CONTAINER_NAME`/`CONTAINER_NAME`)
 * 4. `OTEL_RESOURCE_ATTRIBUTES`
 * 5. OTel `defaultResource()` (`telemetry.sdk.*`)
 */
export function buildResource(
  cfg: Pick<
    SignetConfig,
    | 'serviceName'
    | 'serviceVersion'
    | 'instanceId'
    | 'environment'
    | 'namespace'
    | 'resourceAttributes'
  >,
  env: NodeJS.ProcessEnv = process.env,
): Resource {
  const attrs: Record<string, ResourceAttributeValue> = {
    ...parseOtelResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES),
  };

  const k8sNamespace = env.K8S_NAMESPACE_NAME?.trim() || env.POD_NAMESPACE?.trim();
  const k8sPod = env.K8S_POD_NAME?.trim() || env.POD_NAME?.trim();
  const k8sNode = env.K8S_NODE_NAME?.trim() || env.NODE_NAME?.trim();
  const k8sContainer = env.K8S_CONTAINER_NAME?.trim() || env.CONTAINER_NAME?.trim();

  if (k8sNamespace) {
    attrs[ATTR_K8S_NAMESPACE_NAME] = k8sNamespace;
  }
  if (k8sPod) {
    attrs[ATTR_K8S_POD_NAME] = k8sPod;
  }
  if (k8sNode) {
    attrs[ATTR_K8S_NODE_NAME] = k8sNode;
  }
  if (k8sContainer) {
    attrs[ATTR_K8S_CONTAINER_NAME] = k8sContainer;
  }

  if (cfg.resourceAttributes) {
    for (const [k, v] of Object.entries(cfg.resourceAttributes)) {
      if (v !== undefined) {
        attrs[k] = v;
      }
    }
  }

  const instanceId = cfg.instanceId?.trim() || hostname();
  attrs[ATTR_SERVICE_NAME] = cfg.serviceName;
  attrs[ATTR_SERVICE_INSTANCE_ID] = instanceId;
  attrs[ATTR_PROCESS_PID] = process.pid;

  if (cfg.serviceVersion) {
    attrs[ATTR_SERVICE_VERSION] = cfg.serviceVersion;
  }
  if (cfg.environment) {
    attrs[ATTR_DEPLOYMENT_ENVIRONMENT_NAME] = cfg.environment;
  }
  if (cfg.namespace) {
    attrs[ATTR_K8S_NAMESPACE_NAME] = cfg.namespace;
  }

  return defaultResource().merge(resourceFromAttributes(attrs));
}
