import type { Resource } from '@opentelemetry/resources';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type IMetricReader,
  type PushMetricExporter,
  type ViewOptions,
} from '@opentelemetry/sdk-metrics';
import { OTLPMetricExporter as OTLPMetricHTTPExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPMetricExporter as OTLPMetricGRPCExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import {
  buildGRPCExporterOptions,
  buildHTTPExporterOptions,
  parseEndpoint,
  resolveHeaders,
  resolveTLS,
  withExplicitHeadersEnvIsolation,
  type TLSConfig,
} from '../otlp/transport.js';

export interface MetricsProviderConfig {
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  tls?: TLSConfig;
  /** PeriodicReader interval in ms; 0/undefined defaults to 15000ms, negatives rejected. */
  pushIntervalMs?: number;
  /** Explicit readers in addition to any OTLP reader. */
  readers?: IMetricReader[];
  /** Custom metric views. */
  views?: ViewOptions[];
}

export interface ResolvedMetricsProviderConfig {
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  tls?: TLSConfig;
  pushIntervalMs: number;
  readers?: IMetricReader[];
  views?: ViewOptions[];
}

function createExporter(
  cfg: { otlpEndpoint: string; otlpHeaders?: Record<string, string> },
  tls: TLSConfig | undefined,
): PushMetricExporter {
  const endpoint = parseEndpoint(cfg.otlpEndpoint);
  return withExplicitHeadersEnvIsolation(cfg.otlpHeaders !== undefined, 'METRICS', () => {
    if (endpoint.http) {
      return new OTLPMetricHTTPExporter(
        buildHTTPExporterOptions(endpoint, '/v1/metrics', cfg.otlpHeaders, tls),
      );
    }
    return new OTLPMetricGRPCExporter(
      buildGRPCExporterOptions(endpoint, cfg.otlpHeaders, tls),
    );
  });
}

export function createMeterProviderWithConfig(
  resource: Resource,
  cfg: MetricsProviderConfig,
): { provider: MeterProvider; config: ResolvedMetricsProviderConfig } {
  const pushIntervalMs =
    cfg.pushIntervalMs === undefined || cfg.pushIntervalMs === 0 ? 15_000 : cfg.pushIntervalMs;

  if (!Number.isFinite(pushIntervalMs) || pushIntervalMs < 0) {
    throw new Error('metrics: pushIntervalMs must be positive');
  }

  const explicitReaders = cfg.readers ?? [];
  if (!cfg.otlpEndpoint && explicitReaders.length === 0) {
    throw new Error('metrics: otlpEndpoint or readers is required');
  }

  for (let i = 0; i < explicitReaders.length; i++) {
    if (!explicitReaders[i]) {
      throw new Error(`metrics: readers[${i}] must not be null or undefined`);
    }
  }

  const views = cfg.views ?? [];
  for (let i = 0; i < views.length; i++) {
    if (!views[i]) {
      throw new Error(`metrics: views[${i}] must not be null or undefined`);
    }
  }

  const headers = resolveHeaders(cfg.otlpHeaders);
  const transport = resolveTLS(cfg.otlpEndpoint, cfg.tls);

  const readers: IMetricReader[] = [...explicitReaders];
  if (cfg.otlpEndpoint) {
    const exporter = createExporter(
      { otlpEndpoint: cfg.otlpEndpoint, otlpHeaders: headers },
      transport,
    );
    readers.push(
      new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: pushIntervalMs,
      }),
    );
  }

  const provider = new MeterProvider({
    resource,
    readers,
    ...(views.length > 0 ? { views: [...views] } : {}),
  });

  return {
    provider,
    config: {
      ...(cfg.otlpEndpoint !== undefined ? { otlpEndpoint: cfg.otlpEndpoint } : {}),
      ...(headers !== undefined ? { otlpHeaders: headers } : {}),
      ...(transport !== undefined ? { tls: transport } : {}),
      pushIntervalMs,
      ...(cfg.readers !== undefined ? { readers: [...cfg.readers] } : {}),
      ...(cfg.views !== undefined ? { views: [...cfg.views] } : {}),
    },
  };
}

export function createMeterProvider(
  resource: Resource,
  cfg: MetricsProviderConfig,
): MeterProvider {
  return createMeterProviderWithConfig(resource, cfg).provider;
}
