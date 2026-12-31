import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { defaultResource, resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import type { ResourceAttributeValue, SignetConfig } from './config.js';

const ATTR_SERVICE_INSTANCE_ID = 'service.instance.id';
const ATTR_DEPLOYMENT_ENVIRONMENT_NAME = 'deployment.environment.name';
const ATTR_HOST_NAME = 'host.name';
const ATTR_PROCESS_PID = 'process.pid';
const ATTR_K8S_NAMESPACE_NAME = 'k8s.namespace.name';
const ATTR_K8S_POD_NAME = 'k8s.pod.name';
const ATTR_K8S_NODE_NAME = 'k8s.node.name';
const ATTR_K8S_CONTAINER_NAME = 'k8s.container.name';

export const DEFAULT_K8S_SA_NAMESPACE_PATH =
  '/var/run/secrets/kubernetes.io/serviceaccount/namespace';

/**
 * Reads the mounted Kubernetes ServiceAccount namespace file when running
 * inside a Kubernetes pod. Returns `undefined` outside Kubernetes or if unreadable.
 */
export function detectK8sNamespace(
  saNamespacePath: string = DEFAULT_K8S_SA_NAMESPACE_PATH,
): string | undefined {
  if (!saNamespacePath) {
    return undefined;
  }
  try {
    const content = readFileSync(saNamespacePath, 'utf8').trim();
    return content || undefined;
  } catch {
    return undefined;
  }
}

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
 * 5. Auto-detected host and in-cluster Kubernetes metadata (`host.name` from
 *    `os.hostname()`, `/var/run/secrets/kubernetes.io/serviceaccount/namespace`,
 *    and pod hostname when inside a K8s pod)
 * 6. OTel `defaultResource()` (`telemetry.sdk.*`)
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
  saNamespacePath: string = DEFAULT_K8S_SA_NAMESPACE_PATH,
): Resource {
  const attrs: Record<string, ResourceAttributeValue> = Object.create(null);

  const saNamespace = detectK8sNamespace(saNamespacePath);
  const inK8s = Boolean(saNamespace || env.KUBERNETES_SERVICE_HOST?.trim());
  if (saNamespace) {
    attrs[ATTR_K8S_NAMESPACE_NAME] = saNamespace;
  }
  const host = hostname().trim();
  if (host) {
    attrs[ATTR_HOST_NAME] = host;
    if (inK8s) {
      attrs[ATTR_K8S_POD_NAME] = host;
    }
  }

  Object.assign(attrs, parseOtelResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES));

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
