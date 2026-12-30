import { readFileSync } from 'node:fs';
import { createSecureContext } from 'node:tls';
import type { IMetricReader, ViewOptions } from '@opentelemetry/sdk-metrics';
import { validateCACertificates, type TLSConfig } from './otlp/transport.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type ResourceAttributeValue = string | number | boolean;

export interface MetricsConfig {
  enabled?: boolean;
  /** Views customize metric names, aggregation, and histogram buckets. */
  views?: ViewOptions[];
  /** OTLP periodic reader interval in milliseconds; 0/undefined defaults to 15000ms. */
  pushIntervalMs?: number;
  /**
   * Additional metric readers supplied programmatically. Each reader is owned
   * and shut down by Signet after initialization. Required when metrics are
   * enabled without `otlpEndpoint`.
   */
  readers?: IMetricReader[];
}

export interface TracingConfig {
  enabled?: boolean;
  /** undefined defaults to 1; explicit 0 disables sampling; valid range [0, 1]. */
  sampleRatio?: number;
  /**
   * When true, remote incoming `traceparent` sampled flags (`-01`) are not blindly
   * honored; instead `sampleRatio` is also applied to remote sampled parents.
   * Recommended for public-facing services to prevent external callers from
   * forcing 100% trace sampling. Defaults to `false`.
   */
  ignoreRemoteParentSampling?: boolean;
  /**
   * Whether to include `W3CBaggagePropagator` in the global OTel propagator
   * alongside `W3CTraceContextPropagator`. Defaults to `false` to prevent
   * untrusted inbound `baggage` headers from flowing across service boundaries
   * or leaking internal baggage to third-party outbound HTTP calls.
   */
  propagateBaggage?: boolean;
  /** Batch export interval in milliseconds; 0/undefined defaults to 5000ms. */
  batchTimeoutMs?: number;
  /** Max spans per batch; 0/undefined defaults to min(512, resolved maxQueueSize). */
  maxBatchSize?: number;
  /** In-memory queue capacity; 0/undefined defaults to 2048. */
  maxQueueSize?: number;
}

export interface LoggingConfig {
  enabled?: boolean;
  /** Batch export interval in milliseconds; 0/undefined defaults to 1000ms. */
  exportIntervalMs?: number;
  /** Max log records per batch; 0/undefined defaults to min(512, resolved maxQueueSize). */
  maxBatchSize?: number;
  /** In-memory queue capacity; 0/undefined defaults to 2048. */
  maxQueueSize?: number;
  /** Minimum level for OTLP export; defaults to 'info'. */
  level?: LogLevel;
}

export interface SignetConfig {
  serviceName: string;
  serviceVersion?: string;
  /** Defaults to os.hostname() if empty/omitted. */
  instanceId?: string;
  /** e.g. "production", "staging", "development". */
  environment?: string;
  /** Optional Kubernetes namespace (`k8s.namespace.name`). */
  namespace?: string;
  /** Additional resource attributes (e.g. `k8s.pod.name`, `k8s.node.name`). */
  resourceAttributes?: Record<string, ResourceAttributeValue>;

  /** Shared OTLP URL: grpc://, grpcs://, http://, or https:// */
  otlpEndpoint?: string;
  /** Required for TLS schemes, with non-empty CA; optional client cert/key for mTLS. */
  otlpTls?: TLSConfig;
  /**
   * Explicit OTLP headers.
   * - `undefined` inherits exporter environment headers (`OTEL_EXPORTER_OTLP_HEADERS` /
   *   `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS`).
   * - An explicit object (including `{}`) replaces exporter environment headers so ambient
   *   credentials cannot leak to another collector.
   */
  otlpHeaders?: Record<string, string>;

  /**
   * When true, replaces any pre-existing global OTel ContextManager (useful when
   * another SDK such as Sentry v9 registered a context manager earlier).
   */
  forceContextManager?: boolean;
  /**
   * When true, replaces any pre-existing global OTel providers (TracerProvider,
   * MeterProvider, LoggerProvider, and TextMapPropagator) by calling `disable()`
   * before registration.
   *
   * Defaults to `false` so first-time initialization binds directly into existing
   * proxy tracers without breaking module-level `trace.getTracer()` references,
   * and does not clobber a host application's pre-registered global OTel providers.
   */
  replaceGlobalProviders?: boolean;

  metrics?: MetricsConfig;
  tracing?: TracingConfig;
  logging?: LoggingConfig;
}

export interface ResolvedSignetConfig {
  serviceName: string;
  serviceVersion?: string;
  instanceId: string;
  environment?: string;
  namespace?: string;
  resourceAttributes?: Record<string, ResourceAttributeValue>;
  otlpEndpoint?: string;
  otlpTls?: TLSConfig;
  otlpHeaders?: Record<string, string>;
  forceContextManager?: boolean;
  replaceGlobalProviders?: boolean;
  metrics: MetricsConfig;
  tracing: TracingConfig;
  logging: LoggingConfig;
}

export interface TLSFileOptions {
  caFile: string;
  certFile?: string;
  keyFile?: string;
}

/**
 * Loads server trust and optional mTLS client credentials from PEM files.
 * `caFile` is required. Supply `certFile` and `keyFile` together only for mTLS.
 */
export function tlsConfigFromFiles(options: TLSFileOptions): TLSConfig;
export function tlsConfigFromFiles(
  caFile: string,
  certFile?: string,
  keyFile?: string,
): TLSConfig;
export function tlsConfigFromFiles(
  caFileOrOptions: string | TLSFileOptions,
  certFileArg?: string,
  keyFileArg?: string,
): TLSConfig {
  const { caFile, certFile, keyFile } =
    typeof caFileOrOptions === 'string'
      ? { caFile: caFileOrOptions, certFile: certFileArg, keyFile: keyFileArg }
      : caFileOrOptions;

  if (!caFile) {
    throw new Error('signet: OTLP CA file path is required');
  }
  const hasCert = Boolean(certFile);
  const hasKey = Boolean(keyFile);
  if (hasCert !== hasKey) {
    throw new Error('signet: OTLP TLS certFile and keyFile must be supplied together');
  }

  let ca: Buffer;
  try {
    ca = readFileSync(caFile);
  } catch (err) {
    throw new Error(`signet: read OTLP CA: ${err instanceof Error ? err.message : String(err)}`);
  }

  validateCACertificates(ca, 'TLSv1.2');

  let cert: Buffer | undefined;
  let key: Buffer | undefined;
  if (certFile && keyFile) {
    try {
      cert = readFileSync(certFile);
      key = readFileSync(keyFile);
    } catch (err) {
      throw new Error(
        `signet: load OTLP client certificate: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (cert !== undefined && key !== undefined) {
    try {
      createSecureContext({
        ca,
        minVersion: 'TLSv1.2',
        cert,
        key,
      });
    } catch (err) {
      throw new Error(
        `signet: invalid OTLP TLS credentials: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    ca,
    minVersion: 'TLSv1.2',
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
  };
}

export interface ConfigFromEnvOverrides extends Partial<SignetConfig> {
  /**
   * Default enabled state for signals when an OTLP endpoint is configured and
   * signal-specific env flags (`SIGNET_*_ENABLED`) are unset. Defaults to `true`.
   */
  defaultEnabledWhenEndpointSet?: boolean;
}

function omitUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (!obj) {
    return {};
  }
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const raw of values) {
    if (raw === undefined) {
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed !== '') {
      return trimmed;
    }
  }
  return undefined;
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(`signet: invalid boolean environment value "${raw}"`);
}

function parseNumberEnv(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`signet: invalid numeric value for ${name}`);
  }
  return num;
}

function parseLogLevelEnv(raw: string | undefined): LogLevel | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error'
  ) {
    return normalized;
  }
  throw new Error(`signet: invalid SIGNET_LOGGING_LEVEL "${raw}"`);
}

/**
 * Builds a `SignetConfig` from Signet / OpenTelemetry environment variables with
 * optional programmatic overrides.
 *
 * Supported env vars:
 * - `OTEL_SERVICE_NAME` / `SIGNET_SERVICE_NAME`
 * - `OTEL_SERVICE_VERSION` / `SIGNET_SERVICE_VERSION`
 * - `OTEL_SERVICE_INSTANCE_ID` / `POD_NAME`
 * - `OTEL_ENVIRONMENT` / `APP_ENV` / `NODE_ENV`
 * - `K8S_NAMESPACE_NAME` / `POD_NAMESPACE`
 * - `OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT`
 * - `OTEL_EXPORTER_OTLP_CERTIFICATE` (+ optional `OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE`, `OTEL_EXPORTER_OTLP_CLIENT_KEY`)
 * - `SIGNET_OTLP_API_KEY` (maps to `Authorization: Bearer <key>`)
 * - `SIGNET_METRICS_ENABLED`, `SIGNET_TRACING_ENABLED`, `SIGNET_LOGGING_ENABLED`
 * - `SIGNET_METRICS_PUSH_INTERVAL_MS`, `SIGNET_TRACING_SAMPLE_RATIO`, `SIGNET_LOGGING_LEVEL`
 *
 * When no OTLP endpoint is configured, signals default to disabled so local dev
 * environments without a Signet receiver start cleanly.
 */
export function configFromEnv(
  overrides: ConfigFromEnvOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): SignetConfig {
  const { defaultEnabledWhenEndpointSet = true, ...restOverrides } = overrides;

  const serviceName =
    restOverrides.serviceName !== undefined
      ? restOverrides.serviceName
      : (firstNonEmpty(env.OTEL_SERVICE_NAME, env.SIGNET_SERVICE_NAME) ?? '');

  const serviceVersion =
    restOverrides.serviceVersion !== undefined
      ? restOverrides.serviceVersion
      : firstNonEmpty(env.OTEL_SERVICE_VERSION, env.SIGNET_SERVICE_VERSION);

  const instanceId =
    restOverrides.instanceId !== undefined
      ? restOverrides.instanceId
      : firstNonEmpty(env.OTEL_SERVICE_INSTANCE_ID, env.POD_NAME);

  const environment =
    restOverrides.environment !== undefined
      ? restOverrides.environment
      : firstNonEmpty(env.OTEL_ENVIRONMENT, env.APP_ENV, env.NODE_ENV);

  const namespace =
    restOverrides.namespace !== undefined
      ? restOverrides.namespace
      : firstNonEmpty(env.K8S_NAMESPACE_NAME, env.POD_NAMESPACE);

  const otlpEndpoint =
    restOverrides.otlpEndpoint !== undefined
      ? restOverrides.otlpEndpoint
      : firstNonEmpty(env.OTEL_ENDPOINT, env.OTEL_EXPORTER_OTLP_ENDPOINT);

  const isSecureEndpoint = Boolean(
    otlpEndpoint && (otlpEndpoint.startsWith('https://') || otlpEndpoint.startsWith('grpcs://')),
  );

  let otlpTls = restOverrides.otlpTls;
  if (otlpTls === undefined && isSecureEndpoint) {
    const caFile = firstNonEmpty(env.OTEL_EXPORTER_OTLP_CERTIFICATE);
    const certFile = firstNonEmpty(env.OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE);
    const keyFile = firstNonEmpty(env.OTEL_EXPORTER_OTLP_CLIENT_KEY);
    if (caFile) {
      otlpTls = tlsConfigFromFiles({
        caFile,
        ...(certFile ? { certFile } : {}),
        ...(keyFile ? { keyFile } : {}),
      });
    } else if (certFile || keyFile) {
      throw new Error(
        'signet: OTEL_EXPORTER_OTLP_CERTIFICATE is required when client TLS credentials are set',
      );
    }
  }

  let otlpHeaders = restOverrides.otlpHeaders;
  if (otlpHeaders === undefined) {
    const apiKey = firstNonEmpty(env.SIGNET_OTLP_API_KEY);
    if (apiKey) {
      otlpHeaders = { Authorization: `Bearer ${apiKey}` };
    }
  }

  const defaultSignalEnabled = Boolean(otlpEndpoint) && defaultEnabledWhenEndpointSet;

  const envMetricsEnabled = parseBoolEnv(env.SIGNET_METRICS_ENABLED);
  const envTracingEnabled = parseBoolEnv(env.SIGNET_TRACING_ENABLED);
  const envLoggingEnabled = parseBoolEnv(env.SIGNET_LOGGING_ENABLED);

  const envPushIntervalMs = parseNumberEnv(
    env.SIGNET_METRICS_PUSH_INTERVAL_MS,
    'SIGNET_METRICS_PUSH_INTERVAL_MS',
  );
  const envSampleRatio = parseNumberEnv(
    env.SIGNET_TRACING_SAMPLE_RATIO,
    'SIGNET_TRACING_SAMPLE_RATIO',
  );
  const envLogLevel = parseLogLevelEnv(env.SIGNET_LOGGING_LEVEL);

  const metrics: MetricsConfig = {
    ...(envPushIntervalMs !== undefined ? { pushIntervalMs: envPushIntervalMs } : {}),
    ...omitUndefined(restOverrides.metrics),
    enabled:
      restOverrides.metrics?.enabled ??
      envMetricsEnabled ??
      (defaultSignalEnabled || Boolean(restOverrides.metrics?.readers?.length)),
  };

  const tracing: TracingConfig = {
    ...(envSampleRatio !== undefined ? { sampleRatio: envSampleRatio } : {}),
    ...omitUndefined(restOverrides.tracing),
    enabled: restOverrides.tracing?.enabled ?? envTracingEnabled ?? defaultSignalEnabled,
  };

  const logging: LoggingConfig = {
    ...(envLogLevel !== undefined ? { level: envLogLevel } : {}),
    ...omitUndefined(restOverrides.logging),
    enabled: restOverrides.logging?.enabled ?? envLoggingEnabled ?? defaultSignalEnabled,
  };

  return {
    ...restOverrides,
    serviceName,
    ...(serviceVersion ? { serviceVersion } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(environment ? { environment } : {}),
    ...(namespace ? { namespace } : {}),
    ...(otlpEndpoint ? { otlpEndpoint } : {}),
    ...(otlpTls !== undefined ? { otlpTls } : {}),
    ...(otlpHeaders !== undefined ? { otlpHeaders } : {}),
    metrics,
    tracing,
    logging,
  };
}
