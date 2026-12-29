import type { Resource } from '@opentelemetry/resources';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type Sampler,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter as OTLPTraceHTTPExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPTraceExporter as OTLPTraceGRPCExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import {
  buildGRPCExporterOptions,
  buildHTTPExporterOptions,
  parseEndpoint,
  resolveHeaders,
  resolveTLS,
  withExplicitHeadersEnvIsolation,
  type TLSConfig,
} from '../otlp/transport.js';

export interface TracingProviderConfig {
  otlpEndpoint: string;
  otlpHeaders?: Record<string, string>;
  tls?: TLSConfig;
  /** undefined defaults to 1; explicit 0 disables sampling; valid range [0, 1]. */
  sampleRatio?: number;
  /**
   * When true, applies `sampleRatio` even when a remote `traceparent` carries
   * the sampled flag (`-01`). Defaults to `false`.
   */
  ignoreRemoteParentSampling?: boolean;
  /** Batch timeout in ms; 0/undefined defaults to 5000ms. */
  batchTimeoutMs?: number;
  /** Max batch size; 0/undefined defaults to min(512, resolved maxQueueSize). */
  maxBatchSize?: number;
  /** Max queue size; 0/undefined defaults to 2048. */
  maxQueueSize?: number;
}

export interface ResolvedTracingProviderConfig {
  otlpEndpoint: string;
  otlpHeaders?: Record<string, string>;
  tls?: TLSConfig;
  sampleRatio: number;
  ignoreRemoteParentSampling: boolean;
  batchTimeoutMs: number;
  maxBatchSize: number;
  maxQueueSize: number;
}

function buildSampler(ratio: number, ignoreRemoteParentSampling: boolean): Sampler {
  if (ratio === 0) {
    return new AlwaysOffSampler();
  }
  if (ratio === 1) {
    return new AlwaysOnSampler();
  }
  const ratioSampler = new TraceIdRatioBasedSampler(ratio);
  return new ParentBasedSampler({
    root: ratioSampler,
    ...(ignoreRemoteParentSampling ? { remoteParentSampled: ratioSampler } : {}),
  });
}

function createExporter(
  cfg: { otlpEndpoint: string; otlpHeaders?: Record<string, string> },
  tls: TLSConfig | undefined,
): SpanExporter {
  const endpoint = parseEndpoint(cfg.otlpEndpoint);
  return withExplicitHeadersEnvIsolation(cfg.otlpHeaders !== undefined, 'TRACES', () => {
    if (endpoint.http) {
      return new OTLPTraceHTTPExporter(
        buildHTTPExporterOptions(endpoint, '/v1/traces', cfg.otlpHeaders, tls),
      );
    }
    return new OTLPTraceGRPCExporter(
      buildGRPCExporterOptions(endpoint, cfg.otlpHeaders, tls),
    );
  });
}

export function createTracerProviderWithConfig(
  resource: Resource,
  cfg: TracingProviderConfig,
): { provider: TracerProvider; config: ResolvedTracingProviderConfig } {
  const sampleRatio = cfg.sampleRatio === undefined ? 1.0 : cfg.sampleRatio;
  if (!Number.isFinite(sampleRatio) || sampleRatio < 0 || sampleRatio > 1) {
    throw new Error(`tracing: sampleRatio must be between 0 and 1, got ${sampleRatio}`);
  }
  const ignoreRemoteParentSampling = Boolean(cfg.ignoreRemoteParentSampling);

  const batchTimeoutMs =
    cfg.batchTimeoutMs === undefined || cfg.batchTimeoutMs === 0 ? 5000 : cfg.batchTimeoutMs;
  const maxQueueSize =
    cfg.maxQueueSize === undefined || cfg.maxQueueSize === 0 ? 2048 : cfg.maxQueueSize;
  const maxBatchSize =
    cfg.maxBatchSize === undefined || cfg.maxBatchSize === 0
      ? Math.min(512, maxQueueSize)
      : cfg.maxBatchSize;

  if (
    !Number.isFinite(batchTimeoutMs) ||
    !Number.isInteger(maxBatchSize) ||
    !Number.isInteger(maxQueueSize) ||
    batchTimeoutMs <= 0 ||
    maxBatchSize <= 0 ||
    maxQueueSize <= 0 ||
    maxBatchSize > maxQueueSize
  ) {
    throw new Error(
      'tracing: positive batch settings with maxBatchSize <= maxQueueSize are required',
    );
  }

  const headers = resolveHeaders(cfg.otlpHeaders);
  const transport = resolveTLS(cfg.otlpEndpoint, cfg.tls);
  const exporter = createExporter(
    { otlpEndpoint: cfg.otlpEndpoint, otlpHeaders: headers },
    transport,
  );

  const processor = new BatchSpanProcessor({
    exporter,
    scheduledDelayMillis: batchTimeoutMs,
    maxExportBatchSize: maxBatchSize,
    maxQueueSize,
  });

  const provider = new TracerProvider({
    resource,
    sampler: buildSampler(sampleRatio, ignoreRemoteParentSampling),
    spanProcessors: [processor],
  });

  return {
    provider,
    config: {
      otlpEndpoint: cfg.otlpEndpoint,
      ...(headers !== undefined ? { otlpHeaders: headers } : {}),
      ...(transport !== undefined ? { tls: transport } : {}),
      sampleRatio,
      ignoreRemoteParentSampling,
      batchTimeoutMs,
      maxBatchSize,
      maxQueueSize,
    },
  };
}

export function createTracerProvider(
  resource: Resource,
  cfg: TracingProviderConfig,
): TracerProvider {
  return createTracerProviderWithConfig(resource, cfg).provider;
}
