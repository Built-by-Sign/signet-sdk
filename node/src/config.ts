import { readFileSync } from 'node:fs';
import { createSecureContext } from 'node:tls';
import type { IMetricReader, ViewOptions } from '@opentelemetry/sdk-metrics';
import type { TLSConfig } from './otlp/transport.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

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

  /** Shared OTLP URL: grpc://, grpcs://, http://, or https:// */
  otlpEndpoint?: string;
  /** Required for TLS schemes, with non-empty CA; optional client cert/key for mTLS. */
  otlpTls?: TLSConfig;
  /** undefined inherits exporter environment headers; {} explicitly clears them. */
  otlpHeaders?: Record<string, string>;

  metrics?: MetricsConfig;
  tracing?: TracingConfig;
  logging?: LoggingConfig;
}

export interface ResolvedSignetConfig {
  serviceName: string;
  serviceVersion?: string;
  instanceId: string;
  environment?: string;
  otlpEndpoint?: string;
  otlpTls?: TLSConfig;
  otlpHeaders?: Record<string, string>;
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

  if (!ca.toString('utf8').includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error('signet: OTLP CA file contains no valid certificates');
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

  try {
    createSecureContext({
      ca,
      minVersion: 'TLSv1.2',
      ...(cert !== undefined ? { cert } : {}),
      ...(key !== undefined ? { key } : {}),
    });
  } catch (err) {
    throw new Error(
      `signet: invalid OTLP TLS credentials: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    ca,
    minVersion: 'TLSv1.2',
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
  };
}
