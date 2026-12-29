import type { Resource } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
} from '@opentelemetry/sdk-logs';
import { OTLPLogExporter as OTLPLogHTTPExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPLogExporter as OTLPLogGRPCExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import {
  buildGRPCExporterOptions,
  buildHTTPExporterOptions,
  parseEndpoint,
  resolveHeaders,
  resolveTLS,
  withExplicitHeadersEnvIsolation,
  type TLSConfig,
} from '../otlp/transport.js';

export interface LoggingProviderConfig {
  otlpEndpoint: string;
  otlpHeaders?: Record<string, string>;
  tls?: TLSConfig;
  /** Batch export interval in ms; 0/undefined defaults to 1000ms. */
  exportIntervalMs?: number;
  /** Max batch size; 0/undefined defaults to min(512, resolved maxQueueSize). */
  maxBatchSize?: number;
  /** Max queue size; 0/undefined defaults to 2048. */
  maxQueueSize?: number;
}

export interface ResolvedLoggingProviderConfig {
  otlpEndpoint: string;
  otlpHeaders?: Record<string, string>;
  tls?: TLSConfig;
  exportIntervalMs: number;
  maxBatchSize: number;
  maxQueueSize: number;
}

function createExporter(
  cfg: { otlpEndpoint: string; otlpHeaders?: Record<string, string> },
  tls: TLSConfig | undefined,
): LogRecordExporter {
  const endpoint = parseEndpoint(cfg.otlpEndpoint);
  return withExplicitHeadersEnvIsolation(cfg.otlpHeaders !== undefined, 'LOGS', () => {
    if (endpoint.http) {
      return new OTLPLogHTTPExporter(
        buildHTTPExporterOptions(endpoint, '/v1/logs', cfg.otlpHeaders, tls),
      );
    }
    return new OTLPLogGRPCExporter(
      buildGRPCExporterOptions(endpoint, cfg.otlpHeaders, tls),
    );
  });
}

export function createLoggerProviderWithConfig(
  resource: Resource,
  cfg: LoggingProviderConfig,
): { provider: LoggerProvider; config: ResolvedLoggingProviderConfig } {
  const exportIntervalMs =
    cfg.exportIntervalMs === undefined || cfg.exportIntervalMs === 0 ? 1000 : cfg.exportIntervalMs;
  const maxQueueSize =
    cfg.maxQueueSize === undefined || cfg.maxQueueSize === 0 ? 2048 : cfg.maxQueueSize;
  const maxBatchSize =
    cfg.maxBatchSize === undefined || cfg.maxBatchSize === 0
      ? Math.min(512, maxQueueSize)
      : cfg.maxBatchSize;

  if (
    !Number.isFinite(exportIntervalMs) ||
    !Number.isInteger(maxBatchSize) ||
    !Number.isInteger(maxQueueSize) ||
    exportIntervalMs <= 0 ||
    maxBatchSize <= 0 ||
    maxQueueSize <= 0 ||
    maxBatchSize > maxQueueSize
  ) {
    throw new Error(
      'logging: positive batch settings with maxBatchSize <= maxQueueSize are required',
    );
  }

  const headers = resolveHeaders(cfg.otlpHeaders);
  const transport = resolveTLS(cfg.otlpEndpoint, cfg.tls);
  const exporter = createExporter(
    { otlpEndpoint: cfg.otlpEndpoint, otlpHeaders: headers },
    transport,
  );

  const processor = new BatchLogRecordProcessor({
    exporter,
    scheduledDelayMillis: exportIntervalMs,
    maxExportBatchSize: maxBatchSize,
    maxQueueSize,
  });

  const provider = new LoggerProvider({
    resource,
    processors: [processor],
  });

  return {
    provider,
    config: {
      otlpEndpoint: cfg.otlpEndpoint,
      ...(headers !== undefined ? { otlpHeaders: headers } : {}),
      ...(transport !== undefined ? { tls: transport } : {}),
      exportIntervalMs,
      maxBatchSize,
      maxQueueSize,
    },
  };
}

export function createLoggerProvider(
  resource: Resource,
  cfg: LoggingProviderConfig,
): LoggerProvider {
  return createLoggerProviderWithConfig(resource, cfg).provider;
}
