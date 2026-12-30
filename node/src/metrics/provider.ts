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
  createOTLPExporter,
  resolveHeaders,
  resolveOTLPTransport,
  resolveTLS,
  type ResolvedOTLPTransport,
  type TLSConfig,
} from '../otlp/transport.js';

export interface MetricsProviderConfig {
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  tls?: TLSConfig;
  /** @internal Pre-validated OTLP transport shared across providers by `init()`. */
  resolvedTransport?: ResolvedOTLPTransport;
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

const METRICS_SIGNAL = { envName: 'METRICS', httpPath: '/v1/metrics' } as const;

function createExporter(transport: ResolvedOTLPTransport): PushMetricExporter {
  return createOTLPExporter<PushMetricExporter>(METRICS_SIGNAL, transport, {
    http: (opts) => new OTLPMetricHTTPExporter(opts),
    grpc: (opts) => new OTLPMetricGRPCExporter(opts),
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

  const resolvedTransport = cfg.otlpEndpoint
    ? (cfg.resolvedTransport ?? resolveOTLPTransport(cfg.otlpEndpoint, cfg.otlpHeaders, cfg.tls))
    : undefined;
  const headers = resolvedTransport ? resolvedTransport.headers : resolveHeaders(cfg.otlpHeaders);
  const tls = resolvedTransport ? resolvedTransport.tls : resolveTLS(cfg.otlpEndpoint, cfg.tls);

  const readers: IMetricReader[] = [...explicitReaders];
  if (resolvedTransport) {
    const exporter = createExporter(resolvedTransport);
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
      ...(tls !== undefined ? { tls } : {}),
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
