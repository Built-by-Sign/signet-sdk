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

export interface TLSPemOptions {
  /** Optional CA certificate(s) as raw PEM, `\n`-escaped single-line PEM, or base64-encoded PEM. */
  ca?: Buffer | string;
  /** Optional mTLS client certificate (raw PEM, `\n`-escaped PEM, or base64-encoded PEM). */
  cert?: Buffer | string;
  /** Optional mTLS client private key (raw PEM, `\n`-escaped PEM, or base64-encoded PEM). */
  key?: Buffer | string;
  /** Skip TLS certificate verification (for self-signed internal endpoints). */
  rejectUnauthorized?: boolean;
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64URL_RE = /^[A-Za-z0-9\-_]+$/;

function isNonEmptyPemInput(value: Buffer | string | undefined): value is Buffer | string {
  if (value === undefined) {
    return false;
  }
  return Buffer.isBuffer(value) ? value.length > 0 : value.trim() !== '';
}

function decodePemMaterial(input: Buffer | string): Buffer {
  if (Buffer.isBuffer(input)) {
    return Buffer.from(input);
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return Buffer.alloc(0);
  }
  if (trimmed.includes('-----BEGIN ')) {
    const normalized = trimmed.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
    return Buffer.from(normalized, 'utf8');
  }
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length > 0) {
    let base64Candidate: string | undefined;
    if (compact.length % 4 === 0 && BASE64_RE.test(compact)) {
      base64Candidate = compact;
    } else if (BASE64URL_RE.test(compact)) {
      const padded = compact.replace(/-/g, '+').replace(/_/g, '/');
      const padLen = (4 - (padded.length % 4)) % 4;
      base64Candidate = `${padded}${'='.repeat(padLen)}`;
    }
    if (base64Candidate) {
      const decoded = Buffer.from(base64Candidate, 'base64').toString('utf8');
      if (decoded.includes('-----BEGIN ')) {
        const normalized = decoded.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
        return Buffer.from(normalized, 'utf8');
      }
    }
  }
  return Buffer.from(trimmed, 'utf8');
}

/**
 * Builds and validates a `TLSConfig` from inline PEM content (or base64 / base64url-encoded PEM).
 * `ca` is required in this helper. Supply `cert` and `key` together only for mTLS.
 */
export function tlsConfigFromPEM(options: TLSPemOptions): TLSConfig;
export function tlsConfigFromPEM(
  ca: Buffer | string,
  cert?: Buffer | string,
  key?: Buffer | string,
): TLSConfig;
export function tlsConfigFromPEM(
  caOrOptions: Buffer | string | TLSPemOptions,
  certArg?: Buffer | string,
  keyArg?: Buffer | string,
): TLSConfig {
  const opts: TLSPemOptions =
    typeof caOrOptions === 'string' || Buffer.isBuffer(caOrOptions)
      ? { ca: caOrOptions, cert: certArg, key: keyArg }
      : caOrOptions;
  const { ca, cert, key, rejectUnauthorized } = opts;

  if (!isNonEmptyPemInput(ca)) {
    throw new Error('signet: OTLP CA certificate is required');
  }
  const hasCert = isNonEmptyPemInput(cert);
  const hasKey = isNonEmptyPemInput(key);
  if (hasCert !== hasKey) {
    throw new Error('signet: OTLP TLS cert and key must be supplied together');
  }

  const caBuf = decodePemMaterial(ca);
  validateCACertificates(caBuf, 'TLSv1.2');

  let certBuf: Buffer | undefined;
  let keyBuf: Buffer | undefined;
  if (hasCert && hasKey) {
    certBuf = decodePemMaterial(cert);
    keyBuf = decodePemMaterial(key);
    try {
      createSecureContext({
        ca: caBuf,
        minVersion: 'TLSv1.2',
        cert: certBuf,
        key: keyBuf,
      });
    } catch {
      throw new Error('signet: invalid OTLP TLS client certificate or key');
    }
  }

  return {
    ca: caBuf,
    minVersion: 'TLSv1.2',
    ...(certBuf !== undefined ? { cert: certBuf } : {}),
    ...(keyBuf !== undefined ? { key: keyBuf } : {}),
    ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
  };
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

  return tlsConfigFromPEM({
    ca,
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
  });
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

export interface ParsedSignetDSN {
  otlpEndpoint: string;
  otlpHeaders?: Record<string, string>;
  otlpTls?: TLSConfig;
  environment?: string;
  namespace?: string;
  metricsEnabled?: boolean;
  tracingEnabled?: boolean;
  loggingEnabled?: boolean;
  sampleRatio?: number;
  logLevel?: LogLevel;
}

function safeDecodeURIComponent(raw: string, field: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Error(`signet: invalid DSN ${field}`);
  }
}

/**
 * Parses a Signet connection DSN into validated OTLP endpoint, optional auth
 * headers, optional TLS config, and optional signal/environment settings.
 *
 * Examples:
 * - `https://<token>@otlp.signet.xyz?env=production` (Bearer auth, system CA)
 * - `https://<token>@10.0.1.5:4318?insecure=1&env=staging` (Bearer auth, skip verify)
 * - `https://x-api-key:<token>@otlp.signet.xyz?env=production` (custom header auth)
 * - `http://127.0.0.1:14318?env=staging&logs=0` (local Agent)
 *
 * Errors never include the raw DSN or credential values.
 */
export function parseDSN(raw: string): ParsedSignetDSN {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('signet: DSN must not be empty');
  }

  let scheme: 'grpc' | 'grpcs' | 'http' | 'https';
  let secure: boolean;
  let http: boolean;
  if (trimmed.startsWith('grpc://')) {
    scheme = 'grpc';
    secure = false;
    http = false;
  } else if (trimmed.startsWith('grpcs://')) {
    scheme = 'grpcs';
    secure = true;
    http = false;
  } else if (trimmed.startsWith('http://')) {
    scheme = 'http';
    secure = false;
    http = true;
  } else if (trimmed.startsWith('https://')) {
    scheme = 'https';
    secure = true;
    http = true;
  } else {
    throw new Error('signet: DSN requires grpc://, grpcs://, http://, or https://');
  }

  const normalizedForParse = `${secure ? 'https' : 'http'}://${trimmed.slice(scheme.length + 3)}`;
  let parsed: URL;
  try {
    parsed = new URL(normalizedForParse);
  } catch {
    throw new Error('signet: invalid DSN URL');
  }

  if (parsed.hash !== '' || trimmed.includes('#')) {
    throw new Error('signet: DSN must not contain a fragment');
  }
  if (!parsed.hostname) {
    throw new Error('signet: DSN requires a host');
  }

  const rest = trimmed.slice(scheme.length + 3);
  const queryIdx = rest.indexOf('?');
  const authorityAndPath = queryIdx === -1 ? rest : rest.slice(0, queryIdx);
  const pathIdx = authorityAndPath.indexOf('/');
  const rawAuthorityWithAuth = pathIdx === -1 ? authorityAndPath : authorityAndPath.slice(0, pathIdx);
  const atIdx = rawAuthorityWithAuth.lastIndexOf('@');
  const rawUserinfo = atIdx === -1 ? '' : rawAuthorityWithAuth.slice(0, atIdx);
  const rawHostPort = atIdx === -1 ? rawAuthorityWithAuth : rawAuthorityWithAuth.slice(atIdx + 1);

  const afterBrackets = rawHostPort.startsWith('[')
    ? rawHostPort.slice(rawHostPort.indexOf(']') + 1)
    : rawHostPort;
  if (afterBrackets.endsWith(':')) {
    throw new Error('signet: DSN has an empty port');
  }
  const portColonIdx = afterBrackets.lastIndexOf(':');
  if (portColonIdx !== -1) {
    const rawPort = afterBrackets.slice(portColonIdx + 1);
    const portNum = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || portNum < 1 || portNum > 65535) {
      throw new Error('signet: invalid DSN port');
    }
  }

  const rawPath = pathIdx === -1 ? '' : authorityAndPath.slice(pathIdx);
  if (!http && rawPath !== '' && rawPath !== '/') {
    throw new Error('signet: gRPC DSN must not contain a path');
  }
  const basePath = rawPath.replace(/\/+$/, '');
  const otlpEndpoint = `${scheme}://${rawHostPort}${basePath}`;

  let otlpHeaders: Record<string, string> | undefined;
  if (atIdx !== -1) {
    const colonIdx = rawUserinfo.indexOf(':');
    if (colonIdx === -1) {
      const token = safeDecodeURIComponent(rawUserinfo, 'token');
      if (!token) {
        throw new Error('signet: DSN token must not be empty');
      }
      otlpHeaders = { Authorization: `Bearer ${token}` };
    } else {
      const headerName = safeDecodeURIComponent(rawUserinfo.slice(0, colonIdx), 'auth header name');
      const headerValue = safeDecodeURIComponent(rawUserinfo.slice(colonIdx + 1), 'auth header value');
      if (!headerName || !headerValue) {
        throw new Error('signet: DSN auth header name and value must not be empty');
      }
      otlpHeaders = { [headerName]: headerValue };
    }
  }

  const params = parsed.searchParams;
  const seenKeys = new Set<string>();
  for (const key of params.keys()) {
    if (seenKeys.has(key)) {
      throw new Error(`signet: duplicate DSN parameter "${key}"`);
    }
    seenKeys.add(key);
  }

  const ALLOWED_PARAMS = new Set([
    'env',
    'namespace',
    'insecure',
    'ca',
    'ca_file',
    'logs',
    'metrics',
    'traces',
    'sample',
    'log_level',
  ]);
  for (const key of seenKeys) {
    if (!ALLOWED_PARAMS.has(key)) {
      throw new Error(`signet: unsupported DSN parameter "${key}"`);
    }
  }

  const envParam = firstNonEmpty(params.get('env') ?? undefined);
  const namespaceParam = firstNonEmpty(params.get('namespace') ?? undefined);
  const insecureParam = parseBoolEnv(params.get('insecure') ?? undefined);
  const caParam = firstNonEmpty(params.get('ca') ?? undefined);
  const caFileParam = firstNonEmpty(params.get('ca_file') ?? undefined);
  const logsParam = parseBoolEnv(params.get('logs') ?? undefined);
  const metricsParam = parseBoolEnv(params.get('metrics') ?? undefined);
  const tracesParam = parseBoolEnv(params.get('traces') ?? undefined);
  const sampleParam = parseNumberEnv(params.get('sample') ?? undefined, 'DSN sample');
  const logLevelParam = parseLogLevelEnv(params.get('log_level') ?? undefined);

  if (caParam && caFileParam) {
    throw new Error('signet: DSN ca and ca_file cannot both be set');
  }
  if (!secure && (insecureParam !== undefined || caParam || caFileParam)) {
    throw new Error('signet: DSN TLS parameters require https:// or grpcs://');
  }

  let otlpTls: TLSConfig | undefined;
  if (secure) {
    if (caParam) {
      otlpTls = tlsConfigFromPEM({
        ca: caParam,
        ...(insecureParam === true ? { rejectUnauthorized: false } : {}),
      });
    } else if (caFileParam) {
      const fromFile = tlsConfigFromFiles(caFileParam);
      otlpTls = {
        ...fromFile,
        ...(insecureParam === true ? { rejectUnauthorized: false } : {}),
      };
    } else if (insecureParam === true) {
      otlpTls = { minVersion: 'TLSv1.2', rejectUnauthorized: false };
    }
  }

  return {
    otlpEndpoint,
    ...(otlpHeaders !== undefined ? { otlpHeaders } : {}),
    ...(otlpTls !== undefined ? { otlpTls } : {}),
    ...(envParam !== undefined ? { environment: envParam } : {}),
    ...(namespaceParam !== undefined ? { namespace: namespaceParam } : {}),
    ...(metricsParam !== undefined ? { metricsEnabled: metricsParam } : {}),
    ...(tracingParamOrUndefined(tracesParam)),
    ...(logsParam !== undefined ? { loggingEnabled: logsParam } : {}),
    ...(sampleParam !== undefined ? { sampleRatio: sampleParam } : {}),
    ...(logLevelParam !== undefined ? { logLevel: logLevelParam } : {}),
  };
}

function tracingParamOrUndefined(
  tracesParam: boolean | undefined,
): { tracingEnabled?: boolean } {
  return tracesParam !== undefined ? { tracingEnabled: tracesParam } : {};
}

/**
 * Builds a `SignetConfig` from Signet / OpenTelemetry environment variables with
 * optional programmatic overrides.
 *
 * Supported env vars:
 * - `SIGNET_DSN` (single connection string; e.g. `https://<token>@otlp.signet.xyz?env=production` or `https://<token>@10.0.1.5:4318?insecure=1`)
 * - `OTEL_SERVICE_NAME` / `SIGNET_SERVICE_NAME`
 * - `OTEL_SERVICE_VERSION` / `SIGNET_SERVICE_VERSION`
 * - `OTEL_SERVICE_INSTANCE_ID` / `POD_NAME`
 * - `OTEL_ENVIRONMENT` / `APP_ENV` / `NODE_ENV`
 * - `K8S_NAMESPACE_NAME` / `POD_NAMESPACE`
 * - `OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT`
 * - `SIGNET_OTLP_INSECURE` (skip TLS verification for `https://`/`grpcs://`)
 * - `SIGNET_OTLP_CA_CERT` (+ optional `SIGNET_OTLP_CLIENT_CERT`, `SIGNET_OTLP_CLIENT_KEY`) for inline PEM / `\n`-escaped PEM / base64-encoded PEM
 * - `OTEL_EXPORTER_OTLP_CERTIFICATE` (+ optional `OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE`, `OTEL_EXPORTER_OTLP_CLIENT_KEY`) for PEM file paths (inline `SIGNET_OTLP_*` takes precedence)
 * - `SIGNET_OTLP_API_KEY` (maps to `Authorization: Bearer <key>`)
 * - `SIGNET_METRICS_ENABLED`, `SIGNET_TRACING_ENABLED`, `SIGNET_LOGGING_ENABLED`
 * - `SIGNET_METRICS_PUSH_INTERVAL_MS`, `SIGNET_TRACING_SAMPLE_RATIO`, `SIGNET_LOGGING_LEVEL`
 *
 * When no OTLP endpoint (or `SIGNET_DSN`) is configured, signals default to
 * disabled so local dev environments without a Signet receiver start cleanly.
 */
export function configFromEnv(
  overrides: ConfigFromEnvOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): SignetConfig {
  const { defaultEnabledWhenEndpointSet = true, ...restOverrides } = overrides;

  const rawDsn = firstNonEmpty(env.SIGNET_DSN);
  const dsn = rawDsn ? parseDSN(rawDsn) : undefined;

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
      : firstNonEmpty(env.OTEL_ENVIRONMENT, dsn?.environment, env.APP_ENV, env.NODE_ENV);

  const namespace =
    restOverrides.namespace !== undefined
      ? restOverrides.namespace
      : firstNonEmpty(env.K8S_NAMESPACE_NAME, env.POD_NAMESPACE, dsn?.namespace);

  const otlpEndpoint =
    restOverrides.otlpEndpoint !== undefined
      ? restOverrides.otlpEndpoint
      : firstNonEmpty(dsn?.otlpEndpoint, env.OTEL_ENDPOINT, env.OTEL_EXPORTER_OTLP_ENDPOINT);

  const isSecureEndpoint = Boolean(
    otlpEndpoint && (otlpEndpoint.startsWith('https://') || otlpEndpoint.startsWith('grpcs://')),
  );

  let otlpTls = restOverrides.otlpTls;
  if (otlpTls === undefined && isSecureEndpoint) {
    const inlineCa = firstNonEmpty(env.SIGNET_OTLP_CA_CERT);
    const inlineCert = firstNonEmpty(env.SIGNET_OTLP_CLIENT_CERT);
    const inlineKey = firstNonEmpty(env.SIGNET_OTLP_CLIENT_KEY);
    const caFile = firstNonEmpty(env.OTEL_EXPORTER_OTLP_CERTIFICATE);
    const certFile = firstNonEmpty(env.OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE);
    const keyFile = firstNonEmpty(env.OTEL_EXPORTER_OTLP_CLIENT_KEY);
    const envInsecure = parseBoolEnv(env.SIGNET_OTLP_INSECURE);

    const hasEnvCa = Boolean(inlineCa || caFile);
    const hasCert = Boolean(inlineCert || certFile);
    const hasKey = Boolean(inlineKey || keyFile);

    if (hasCert !== hasKey) {
      throw new Error('signet: OTLP TLS client certificate and key must be supplied together');
    }

    let caBuf: Buffer | undefined;
    if (inlineCa) {
      caBuf = decodePemMaterial(inlineCa);
      validateCACertificates(caBuf, 'TLSv1.2');
    } else if (caFile) {
      try {
        caBuf = readFileSync(caFile);
      } catch (err) {
        throw new Error(`signet: read OTLP CA: ${err instanceof Error ? err.message : String(err)}`);
      }
      validateCACertificates(caBuf, 'TLSv1.2');
    } else if (dsn?.otlpTls?.ca !== undefined) {
      caBuf = Buffer.isBuffer(dsn.otlpTls.ca)
        ? Buffer.from(dsn.otlpTls.ca)
        : Buffer.from(dsn.otlpTls.ca, 'utf8');
    }

    let certBuf: Buffer | undefined;
    let keyBuf: Buffer | undefined;
    if (hasCert && hasKey) {
      if (inlineCert) {
        certBuf = decodePemMaterial(inlineCert);
      } else {
        try {
          certBuf = readFileSync(certFile!);
        } catch (err) {
          throw new Error(
            `signet: load OTLP client certificate: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (inlineKey) {
        keyBuf = decodePemMaterial(inlineKey);
      } else {
        try {
          keyBuf = readFileSync(keyFile!);
        } catch (err) {
          throw new Error(
            `signet: load OTLP client certificate: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      try {
        createSecureContext({
          ...(caBuf !== undefined ? { ca: caBuf } : {}),
          minVersion: 'TLSv1.2',
          cert: certBuf,
          key: keyBuf,
        });
      } catch {
        throw new Error('signet: invalid OTLP TLS client certificate or key');
      }
    }

    const rejectUnauthorized =
      envInsecure !== undefined
        ? (envInsecure ? false : undefined)
        : dsn?.otlpTls?.rejectUnauthorized;

    if (hasEnvCa || hasCert || rejectUnauthorized !== undefined || dsn?.otlpTls !== undefined) {
      otlpTls = {
        minVersion: 'TLSv1.2',
        ...(caBuf !== undefined ? { ca: caBuf } : {}),
        ...(certBuf !== undefined ? { cert: certBuf } : {}),
        ...(keyBuf !== undefined ? { key: keyBuf } : {}),
        ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
      };
    }
  }

  let otlpHeaders = restOverrides.otlpHeaders;
  if (otlpHeaders === undefined) {
    const apiKey = firstNonEmpty(env.SIGNET_OTLP_API_KEY);
    if (apiKey) {
      otlpHeaders = { Authorization: `Bearer ${apiKey}` };
    } else if (dsn?.otlpHeaders) {
      otlpHeaders = { ...dsn.otlpHeaders };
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

  const resolvedSampleRatio = envSampleRatio ?? dsn?.sampleRatio;
  const resolvedLogLevel = envLogLevel ?? dsn?.logLevel;

  const metrics: MetricsConfig = {
    ...(envPushIntervalMs !== undefined ? { pushIntervalMs: envPushIntervalMs } : {}),
    ...omitUndefined(restOverrides.metrics),
    enabled:
      restOverrides.metrics?.enabled ??
      envMetricsEnabled ??
      dsn?.metricsEnabled ??
      (defaultSignalEnabled || Boolean(restOverrides.metrics?.readers?.length)),
  };

  const tracing: TracingConfig = {
    ...(resolvedSampleRatio !== undefined ? { sampleRatio: resolvedSampleRatio } : {}),
    ...omitUndefined(restOverrides.tracing),
    enabled:
      restOverrides.tracing?.enabled ??
      envTracingEnabled ??
      dsn?.tracingEnabled ??
      defaultSignalEnabled,
  };

  const logging: LoggingConfig = {
    ...(resolvedLogLevel !== undefined ? { level: resolvedLogLevel } : {}),
    ...omitUndefined(restOverrides.logging),
    enabled:
      restOverrides.logging?.enabled ??
      envLoggingEnabled ??
      dsn?.loggingEnabled ??
      defaultSignalEnabled,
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
