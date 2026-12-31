import { context as otelContext, trace, type Context } from '@opentelemetry/api';

/**
 * Standard structured log field keys shared across Signet SDKs.
 */
export const KEY_TRACE_ID = 'trace.id';
export const KEY_SPAN_ID = 'span.id';
export const KEY_SERVICE_ID = 'service.id';
export const KEY_SERVICE = 'service.name';
export const KEY_VERSION = 'service.version';
export const KEY_ENVIRONMENT = 'deployment.environment.name';
export const KEY_NAMESPACE = 'k8s.namespace.name';
export const KEY_TIMESTAMP = 'ts';
export const KEY_CALLER = 'caller';
export const KEY_LEVEL = 'level';
export const KEY_MESSAGE = 'msg';
export const KEY_ERROR = 'error';
export const KEY_OPERATION = 'operation';
export const KEY_LATENCY = 'latency';

export interface ServiceIdentity {
  serviceName: string;
  serviceVersion?: string;
  instanceId: string;
  environment?: string;
  namespace?: string;
}

export interface TraceLogFields {
  'trace.id'?: string;
  'span.id'?: string;
}

export interface ServiceLogFields {
  'service.name': string;
  'service.version': string;
  'service.id': string;
  'deployment.environment.name'?: string;
  'k8s.namespace.name'?: string;
}

/**
 * Returns standard top-level service identity fields for structured local logs.
 */
export function getServiceLogFields(identity: ServiceIdentity): ServiceLogFields {
  const fields: ServiceLogFields = {
    [KEY_SERVICE]: identity.serviceName,
    [KEY_VERSION]: identity.serviceVersion ?? '',
    [KEY_SERVICE_ID]: identity.instanceId,
  };
  const env = identity.environment?.trim();
  if (env) {
    fields[KEY_ENVIRONMENT] = env;
  }
  const ns = identity.namespace?.trim();
  if (ns) {
    fields[KEY_NAMESPACE] = ns;
  }
  return fields;
}

/**
 * Extracts top-level trace.id and span.id from the given context (or the active
 * AsyncLocalStorage context when omitted). Returns an empty object when no valid
 * span context is active.
 */
export function getTraceLogFields(ctx?: Context): TraceLogFields {
  const spanContext = trace.getSpanContext(ctx ?? otelContext.active());
  if (!spanContext || !trace.isSpanContextValid(spanContext)) {
    return {};
  }
  return {
    [KEY_TRACE_ID]: spanContext.traceId,
    [KEY_SPAN_ID]: spanContext.spanId,
  };
}
