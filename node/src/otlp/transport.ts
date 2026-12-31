import { X509Certificate } from 'node:crypto';
import { createSecureContext, type SecureContextOptions } from 'node:tls';
import { credentials, Metadata, type ChannelCredentials } from '@grpc/grpc-js';

export interface Endpoint {
  host: string;
  basePath: string;
  http: boolean;
  secure: boolean;
}

export interface ResolvedOTLPTransport {
  endpoint: Endpoint;
  headers?: Record<string, string>;
  tls?: TLSConfig;
}

export type OTLPSignalPath = '/v1/traces' | '/v1/metrics' | '/v1/logs';

export interface OTLPSignalDescriptor {
  envName: OTLPSignalEnvName;
  httpPath: OTLPSignalPath;
}

export interface OTLPExporterFactories<TExporter> {
  http: (options: ReturnType<typeof buildHTTPExporterOptions>) => TExporter;
  grpc: (options: ReturnType<typeof buildGRPCExporterOptions>) => TExporter;
}

export interface TLSConfig {
  /** Optional custom CA bundle. When omitted on https/grpcs, the system root CAs are used. */
  ca?: Buffer | string;
  cert?: Buffer | string;
  key?: Buffer | string;
  /**
   * Custom TLS SNI / servername override. Supported for `https://` endpoints only;
   * `grpcs://` rejects `servername` because OTel's gRPC exporter does not expose
   * channel options (`grpc.ssl_target_name_override`).
   */
  servername?: string;
  rejectUnauthorized?: boolean;
  /** Minimum TLS protocol version. Defaults to `'TLSv1.2'`. */
  minVersion?: SecureContextOptions['minVersion'];
}

const VALID_HEADER_NAME_RE = /^[a-z0-9\-_.]+$/;

export function parseEndpoint(raw: string): Endpoint {
  if (!raw || raw.trim() !== raw) {
    throw new Error('signet: invalid OTLP endpoint URL');
  }

  let scheme: string;
  let http: boolean;
  let secure: boolean;
  if (raw.startsWith('grpc://')) {
    scheme = 'grpc';
    http = false;
    secure = false;
  } else if (raw.startsWith('grpcs://')) {
    scheme = 'grpcs';
    http = false;
    secure = true;
  } else if (raw.startsWith('http://')) {
    scheme = 'http';
    http = true;
    secure = false;
  } else if (raw.startsWith('https://')) {
    scheme = 'https';
    http = true;
    secure = true;
  } else {
    throw new Error('signet: OTLP endpoint requires grpc://, grpcs://, http://, or https://');
  }

  if (raw.includes('?') || raw.includes('#')) {
    throw new Error(
      'signet: OTLP endpoint requires a host and must not contain credentials, query, or fragment',
    );
  }

  // Parse using http(s):// so Node's WHATWG URL parser applies strict authority rules
  // (non-special schemes like grpc:// skip port validation in WHATWG URL).
  const normalizedForParse = `${secure ? 'https' : 'http'}://${raw.slice(scheme.length + 3)}`;
  let parsed: URL;
  try {
    parsed = new URL(normalizedForParse);
  } catch {
    throw new Error('signet: invalid OTLP endpoint URL');
  }

  const authorityEnd = raw.indexOf('/', scheme.length + 3);
  const rawAuthority =
    authorityEnd === -1 ? raw.slice(scheme.length + 3) : raw.slice(scheme.length + 3, authorityEnd);

  if (!parsed.hostname || parsed.username !== '' || parsed.password !== '' || rawAuthority.includes('@')) {
    throw new Error(
      'signet: OTLP endpoint requires a host and must not contain credentials, query, or fragment',
    );
  }

  // Detect explicit empty port like "http://localhost:" or "http://[::1]:"
  const afterBrackets = rawAuthority.startsWith('[')
    ? rawAuthority.slice(rawAuthority.indexOf(']') + 1)
    : rawAuthority;
  if (afterBrackets.endsWith(':')) {
    throw new Error('signet: OTLP endpoint has an empty port');
  }

  const colonIdx = afterBrackets.lastIndexOf(':');
  if (colonIdx !== -1) {
    const rawPort = afterBrackets.slice(colonIdx + 1);
    const portNum = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || portNum < 1 || portNum > 65535) {
      throw new Error('signet: invalid OTLP endpoint port');
    }
  }

  const rawPath = authorityEnd === -1 ? '' : raw.slice(authorityEnd);
  if (!http && rawPath !== '' && rawPath !== '/') {
    throw new Error('signet: gRPC endpoint must not contain a path');
  }

  const basePath = rawPath.replace(/\/+$/, '');
  return {
    host: rawAuthority,
    basePath,
    http,
    secure,
  };
}

export function cloneTLSConfig(cfg: TLSConfig): TLSConfig {
  return {
    ...(cfg.ca !== undefined
      ? { ca: Buffer.isBuffer(cfg.ca) ? Buffer.from(cfg.ca) : cfg.ca }
      : {}),
    ...(cfg.cert !== undefined
      ? { cert: Buffer.isBuffer(cfg.cert) ? Buffer.from(cfg.cert) : cfg.cert }
      : {}),
    ...(cfg.key !== undefined
      ? { key: Buffer.isBuffer(cfg.key) ? Buffer.from(cfg.key) : cfg.key }
      : {}),
    ...(cfg.servername !== undefined ? { servername: cfg.servername } : {}),
    ...(cfg.rejectUnauthorized !== undefined
      ? { rejectUnauthorized: cfg.rejectUnauthorized }
      : {}),
    ...(cfg.minVersion !== undefined ? { minVersion: cfg.minVersion } : {}),
  };
}

function toBuffer(value: Buffer | string): Buffer {
  return Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, 'utf8');
}

const PEM_CERTIFICATE_BLOCK_RE =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/**
 * Validates that `ca` contains one or more syntactically and cryptographically
 * parseable PEM X.509 certificate blocks (supporting multi-certificate CA bundles)
 * and can be loaded into a TLS SecureContext.
 */
export function validateCACertificates(
  ca: Buffer | string,
  minVersion?: SecureContextOptions['minVersion'],
): void {
  const text = Buffer.isBuffer(ca) ? ca.toString('utf8') : ca;
  const blocks = text.match(PEM_CERTIFICATE_BLOCK_RE);
  if (!blocks || blocks.length === 0) {
    throw new Error('signet: OTLP TLS ca must contain at least one CA certificate');
  }

  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new Error('signet: OTLP TLS ca contains no valid certificates');
    }
  }

  try {
    createSecureContext({
      ca,
      minVersion: minVersion ?? 'TLSv1.2',
    });
  } catch {
    throw new Error('signet: OTLP TLS ca contains no valid certificates');
  }
}

export function resolveTLS(endpoint: string | undefined, cfg: TLSConfig | undefined): TLSConfig | undefined {
  if (!endpoint) {
    if (cfg !== undefined) {
      throw new Error('signet: OTLP TLS config requires an endpoint');
    }
    return undefined;
  }

  const parsed = parseEndpoint(endpoint);
  if (!parsed.secure) {
    if (cfg !== undefined) {
      throw new Error('signet: OTLP TLS config conflicts with plaintext endpoint scheme');
    }
    return undefined;
  }

  // Secure scheme without explicit TLSConfig uses system root CAs with TLSv1.2+.
  if (cfg === undefined) {
    return { minVersion: 'TLSv1.2' };
  }

  if (!parsed.http && cfg.servername !== undefined && cfg.servername !== '') {
    throw new Error(
      'signet: OTLP TLS servername is not supported for gRPC endpoints; use https:// or connect via the certificate hostname',
    );
  }

  const hasCert = cfg.cert !== undefined && cfg.cert.length > 0;
  const hasKey = cfg.key !== undefined && cfg.key.length > 0;
  if (hasCert !== hasKey) {
    throw new Error('signet: OTLP TLS cert and key must be supplied together');
  }

  if (cfg.ca !== undefined) {
    if (cfg.ca.length === 0) {
      throw new Error('signet: OTLP TLS ca must contain at least one CA certificate');
    }
    validateCACertificates(cfg.ca, cfg.minVersion);
  }

  if (hasCert && hasKey) {
    try {
      createSecureContext({
        ...(cfg.ca !== undefined ? { ca: cfg.ca } : {}),
        cert: cfg.cert,
        key: cfg.key,
        minVersion: cfg.minVersion ?? 'TLSv1.2',
      });
    } catch {
      throw new Error('signet: invalid OTLP TLS client certificate or key');
    }
  }

  const cloned = cloneTLSConfig(cfg);
  if (cloned.minVersion === undefined) {
    cloned.minVersion = 'TLSv1.2';
  }
  return cloned;
}

/**
 * Validates and copies explicit headers, normalizing names to lowercase for HTTP and gRPC.
 * - `undefined` inherits exporter environment headers (`OTEL_EXPORTER_OTLP_HEADERS` /
 *   `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS`).
 * - An explicit object (including `{}`) replaces exporter environment headers so ambient
 *   credentials cannot leak to another collector.
 * Credentials are never included in validation errors.
 */
export function resolveHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) {
    return undefined;
  }

  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (!name || !VALID_HEADER_NAME_RE.test(name)) {
      throw new Error('signet: invalid OTLP header name');
    }
    if (Object.prototype.hasOwnProperty.call(result, name)) {
      throw new Error('signet: duplicate OTLP header names ignoring case');
    }
    if (typeof value !== 'string') {
      throw new Error('signet: OTLP header values must contain only printable ASCII characters');
    }
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code < 32 || code > 126) {
        throw new Error('signet: OTLP header values must contain only printable ASCII characters');
      }
    }
    result[name] = value;
  }
  return result;
}

export function buildHTTPExporterOptions(
  endpoint: Endpoint,
  signalPath: '/v1/traces' | '/v1/metrics' | '/v1/logs',
  headers: Record<string, string> | undefined,
  tls: TLSConfig | undefined,
): {
  url: string;
  headers?: Record<string, string>;
  httpAgentOptions?: {
    keepAlive: boolean;
    ca?: Buffer | string;
    cert?: Buffer | string;
    key?: Buffer | string;
    servername?: string;
    rejectUnauthorized?: boolean;
    minVersion?: SecureContextOptions['minVersion'];
  };
} {
  const scheme = endpoint.secure ? 'https' : 'http';
  const url = `${scheme}://${endpoint.host}${endpoint.basePath}${signalPath}`;
  const opts: {
    url: string;
    headers?: Record<string, string>;
    httpAgentOptions?: {
      keepAlive: boolean;
      ca?: Buffer | string;
      cert?: Buffer | string;
      key?: Buffer | string;
      servername?: string;
      rejectUnauthorized?: boolean;
      minVersion?: SecureContextOptions['minVersion'];
    };
  } = { url };

  if (headers !== undefined) {
    opts.headers = { ...headers };
  }

  if (tls !== undefined) {
    opts.httpAgentOptions = {
      keepAlive: true,
      minVersion: tls.minVersion ?? 'TLSv1.2',
      ...(tls.ca !== undefined ? { ca: tls.ca } : {}),
      ...(tls.cert !== undefined ? { cert: tls.cert } : {}),
      ...(tls.key !== undefined ? { key: tls.key } : {}),
      ...(tls.servername !== undefined ? { servername: tls.servername } : {}),
      ...(tls.rejectUnauthorized !== undefined
        ? { rejectUnauthorized: tls.rejectUnauthorized }
        : {}),
    };
  }

  return opts;
}

export type OTLPSignalEnvName = 'TRACES' | 'METRICS' | 'LOGS';

/**
 * Temporarily suppresses `OTEL_EXPORTER_OTLP_HEADERS` and
 * `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS` during synchronous OTel exporter
 * construction when explicit `otlpHeaders` (including `{}`) are provided.
 *
 * OTel's JS exporters read those env vars synchronously inside their constructor
 * and merge them under user headers; suppressing them during construction ensures
 * explicit headers (and `{}`) replace ambient environment headers identically to
 * the Go SDK instead of leaking unrelated env credentials.
 */
export function withExplicitHeadersEnvIsolation<T>(
  hasExplicitHeaders: boolean,
  signal: OTLPSignalEnvName,
  factory: () => T,
): T {
  if (!hasExplicitHeaders) {
    return factory();
  }
  const envKeys = ['OTEL_EXPORTER_OTLP_HEADERS', `OTEL_EXPORTER_OTLP_${signal}_HEADERS`];
  const saved: Array<[string, string | undefined]> = [];
  for (const key of envKeys) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) {
      saved.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  try {
    return factory();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

export function buildGRPCExporterOptions(
  endpoint: Endpoint,
  headers: Record<string, string> | undefined,
  tls: TLSConfig | undefined,
): {
  url: string;
  credentials: ChannelCredentials;
  metadata?: Metadata;
} {
  const url = `${endpoint.secure ? 'https' : 'http'}://${endpoint.host}`;
  let channelCredentials: ChannelCredentials;
  if (!endpoint.secure) {
    channelCredentials = credentials.createInsecure();
  } else {
    if (tls?.servername !== undefined && tls.servername !== '') {
      throw new Error(
        'signet: OTLP TLS servername is not supported for gRPC endpoints; use https:// or connect via the certificate hostname',
      );
    }
    const secureContext = createSecureContext({
      minVersion: tls?.minVersion ?? 'TLSv1.2',
      ...(tls?.ca !== undefined ? { ca: toBuffer(tls.ca) } : {}),
      ...(tls?.cert !== undefined ? { cert: toBuffer(tls.cert) } : {}),
      ...(tls?.key !== undefined ? { key: toBuffer(tls.key) } : {}),
    });
    channelCredentials = credentials.createFromSecureContext(
      secureContext,
      tls?.rejectUnauthorized === false ? { rejectUnauthorized: false } : undefined,
    );
  }

  let metadata: Metadata | undefined;
  if (headers !== undefined) {
    metadata = new Metadata();
    for (const [k, v] of Object.entries(headers)) {
      metadata.set(k, v);
    }
  }

  return {
    url,
    credentials: channelCredentials,
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

/**
 * Resolves and validates OTLP endpoint, explicit headers, and TLS settings once
 * so multi-signal initialization can share the validated transport configuration
 * without repeating PEM/X.509 certificate parsing across providers.
 */
export function resolveOTLPTransport(
  otlpEndpoint: string,
  otlpHeaders?: Record<string, string>,
  tls?: TLSConfig,
): ResolvedOTLPTransport {
  const endpoint = parseEndpoint(otlpEndpoint);
  const headers = resolveHeaders(otlpHeaders);
  const resolvedTls = resolveTLS(otlpEndpoint, tls);
  return {
    endpoint,
    ...(headers !== undefined ? { headers } : {}),
    ...(resolvedTls !== undefined ? { tls: resolvedTls } : {}),
  };
}

/**
 * Creates a signal-specific OTLP HTTP or gRPC exporter from a validated transport
 * configuration while isolating ambient `OTEL_EXPORTER_OTLP_*_HEADERS` whenever
 * explicit headers (including `{}`) were provided.
 */
export function createOTLPExporter<TExporter>(
  signal: OTLPSignalDescriptor,
  transport: ResolvedOTLPTransport,
  factories: OTLPExporterFactories<TExporter>,
): TExporter {
  return withExplicitHeadersEnvIsolation(
    transport.headers !== undefined,
    signal.envName,
    () => {
      if (transport.endpoint.http) {
        return factories.http(
          buildHTTPExporterOptions(
            transport.endpoint,
            signal.httpPath,
            transport.headers,
            transport.tls,
          ),
        );
      }
      return factories.grpc(
        buildGRPCExporterOptions(
          transport.endpoint,
          transport.headers,
          transport.tls,
        ),
      );
    },
  );
}
