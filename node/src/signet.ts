import { hostname } from 'node:os';
import {
  context as otelContext,
  logs as otelLogs,
  metrics as otelMetrics,
  propagation as otelPropagation,
  trace as otelTrace,
  type TextMapPropagator,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import type { LoggerProvider } from '@opentelemetry/sdk-logs';
import type { MeterProvider } from '@opentelemetry/sdk-metrics';
import type { TracerProvider } from '@opentelemetry/sdk-trace';
import {
  configFromEnv,
  type ConfigFromEnvOverrides,
  type LoggingConfig,
  type MetricsConfig,
  type ResolvedSignetConfig,
  type SignetConfig,
  type TracingConfig,
} from './config.js';
import { createHealthHandler, type HealthHandler } from './health/handler.js';
import {
  createLogger,
  type LogSink,
  type SignetLogger,
} from './logging/logger.js';
import { createLoggerProviderWithConfig } from './logging/provider.js';
import { createMeterProviderWithConfig } from './metrics/provider.js';
import {
  cloneTLSConfig,
  resolveHeaders,
  resolveOTLPTransport,
  resolveTLS,
  type ResolvedOTLPTransport,
} from './otlp/transport.js';
import { buildResource } from './resource.js';
import { registerRuntimeMetrics } from './runtime/collector.js';
import { registerHeartbeat } from './runtime/heartbeat.js';
import { createTracerProviderWithConfig } from './tracing/provider.js';

const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;

type CleanupFn = () => Promise<void> | void;

export interface CloseOptions {
  /** Maximum time to wait for all cleanups in ms. Defaults to 10000ms. */
  timeoutMs?: number;
}

function validateConfig(cfg: ResolvedSignetConfig): ResolvedOTLPTransport | undefined {
  if (!cfg.serviceName) {
    throw new Error('signet: config.serviceName is required');
  }
  if (cfg.metrics.enabled && cfg.metrics.views) {
    for (let i = 0; i < cfg.metrics.views.length; i++) {
      if (!cfg.metrics.views[i]) {
        throw new Error(`signet: config.metrics.views[${i}] must not be null or undefined`);
      }
    }
  }
  let sharedTransport: ResolvedOTLPTransport | undefined;
  if (cfg.otlpEndpoint) {
    sharedTransport = resolveOTLPTransport(cfg.otlpEndpoint, cfg.otlpHeaders, cfg.otlpTls);
  } else {
    resolveTLS(cfg.otlpEndpoint, cfg.otlpTls);
  }
  if (cfg.tracing.enabled && !cfg.otlpEndpoint) {
    throw new Error('signet: config.otlpEndpoint is required when tracing is enabled');
  }
  if (cfg.metrics.enabled && !cfg.otlpEndpoint && (!cfg.metrics.readers || cfg.metrics.readers.length === 0)) {
    throw new Error(
      'signet: config.otlpEndpoint or config.metrics.readers is required when metrics are enabled',
    );
  }
  if (cfg.logging.enabled && !cfg.otlpEndpoint) {
    throw new Error('signet: config.otlpEndpoint is required when logging is enabled');
  }
  return sharedTransport;
}

async function runWithTimeout(fn: () => Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) {
    await fn();
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`signet: close timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function shallowCopyConfig(cfg: ResolvedSignetConfig): ResolvedSignetConfig {
  return {
    ...cfg,
    ...(cfg.resourceAttributes ? { resourceAttributes: { ...cfg.resourceAttributes } } : {}),
    ...(cfg.otlpTls ? { otlpTls: cloneTLSConfig(cfg.otlpTls) } : {}),
    ...(cfg.otlpHeaders ? { otlpHeaders: { ...cfg.otlpHeaders } } : {}),
    metrics: {
      ...cfg.metrics,
      ...(cfg.metrics.readers ? { readers: [...cfg.metrics.readers] } : {}),
      ...(cfg.metrics.views ? { views: [...cfg.metrics.views] } : {}),
    },
    tracing: { ...cfg.tracing },
    logging: { ...cfg.logging },
  };
}

let activeGlobalPropagatorOwner: symbol | undefined;

function ensureContextManager(force = false): CleanupFn | undefined {
  const manager = new AsyncLocalStorageContextManager();
  manager.enable();
  let registered = otelContext.setGlobalContextManager(manager);
  if (!registered && force) {
    otelContext.disable();
    registered = otelContext.setGlobalContextManager(manager);
  }
  if (!registered) {
    manager.disable();
    return undefined;
  }
  return () => {
    manager.disable();
  };
}

function registerGlobalMeterProvider(
  provider: MeterProvider,
  replace: boolean,
): CleanupFn | undefined {
  let registered = otelMetrics.setGlobalMeterProvider(provider);
  if (!registered && replace) {
    otelMetrics.disable();
    registered = otelMetrics.setGlobalMeterProvider(provider);
  }
  if (!registered) {
    return undefined;
  }
  return () => {
    if (otelMetrics.getMeterProvider() === provider) {
      otelMetrics.disable();
    }
  };
}

function registerGlobalTracerProvider(
  provider: TracerProvider,
  replace: boolean,
): CleanupFn | undefined {
  let registered = otelTrace.setGlobalTracerProvider(provider);
  if (!registered && replace) {
    otelTrace.disable();
    registered = otelTrace.setGlobalTracerProvider(provider);
  }
  if (!registered) {
    return undefined;
  }
  return () => {
    const current = otelTrace.getTracerProvider() as {
      getDelegate?: () => unknown;
    };
    const delegate = typeof current.getDelegate === 'function' ? current.getDelegate() : current;
    if (delegate === provider) {
      otelTrace.disable();
    }
  };
}

function registerGlobalPropagator(
  propagator: TextMapPropagator,
  replace: boolean,
): CleanupFn | undefined {
  let registered = otelPropagation.setGlobalPropagator(propagator);
  if (!registered && replace) {
    otelPropagation.disable();
    registered = otelPropagation.setGlobalPropagator(propagator);
  }
  if (!registered) {
    return undefined;
  }
  const owner = Symbol('signet.global.propagator');
  activeGlobalPropagatorOwner = owner;
  return () => {
    if (activeGlobalPropagatorOwner === owner) {
      activeGlobalPropagatorOwner = undefined;
      otelPropagation.disable();
    }
  };
}

function registerGlobalLoggerProvider(
  provider: LoggerProvider,
  replace: boolean,
): CleanupFn | undefined {
  let registered = otelLogs.setGlobalLoggerProvider(provider);
  if (!registered && replace) {
    otelLogs.disable();
    registered = otelLogs.setGlobalLoggerProvider(provider);
  }
  if (!registered) {
    return undefined;
  }
  return () => {
    const current = otelLogs.getLoggerProvider() as {
      getDelegate?: () => unknown;
    };
    const delegate = typeof current.getDelegate === 'function' ? current.getDelegate() : current;
    if (delegate === provider) {
      otelLogs.disable();
    }
  };
}

/**
 * Initialized Signet observability instance.
 * Owns OTel provider lifecycle and exposes providers, logging helper, and health handler.
 */
export class Signet {
  private readonly cfg: ResolvedSignetConfig;
  private readonly resolvedNamespace?: string;
  private readonly _meterProvider?: MeterProvider;
  private readonly _tracerProvider?: TracerProvider;
  private readonly _loggerProvider?: LoggerProvider;
  private readonly _health: HealthHandler;
  private readonly cleanups: CleanupFn[];
  private closePromise?: Promise<void>;

  /** @internal */
  constructor(params: {
    cfg: ResolvedSignetConfig;
    resolvedNamespace?: string;
    meterProvider?: MeterProvider;
    tracerProvider?: TracerProvider;
    loggerProvider?: LoggerProvider;
    health: HealthHandler;
    cleanups: CleanupFn[];
  }) {
    this.cfg = params.cfg;
    this.resolvedNamespace = params.resolvedNamespace;
    this._meterProvider = params.meterProvider;
    this._tracerProvider = params.tracerProvider;
    this._loggerProvider = params.loggerProvider;
    this._health = params.health;
    this.cleanups = params.cleanups;
  }

  /**
   * Returns a shallow copy of the resolved configuration.
   * May include credentials in `otlpHeaders`; do not log or serialize it.
   */
  config(): ResolvedSignetConfig {
    return shallowCopyConfig(this.cfg);
  }

  /** Returns the OTel MeterProvider, or undefined if metrics are disabled. */
  meterProvider(): MeterProvider | undefined {
    return this._meterProvider;
  }

  /** Returns the OTel TracerProvider, or undefined if tracing is disabled. */
  tracerProvider(): TracerProvider | undefined {
    return this._tracerProvider;
  }

  /** Returns the OTel LoggerProvider, or undefined if OTLP logging is disabled. */
  loggerProvider(): LoggerProvider | undefined {
    return this._loggerProvider;
  }

  /** Returns the health handler for `/healthz` and `/readyz`. */
  healthHandler(): HealthHandler {
    return this._health;
  }

  /**
   * Creates a structured SignetLogger wired for service identity, active span
   * correlation (`trace.id` / `span.id`), and OTLP log export:
   * - When `logging.enabled` is false: `sink` is required (throws if omitted/null).
   * - When `logging.enabled` is true and `sink` is omitted/null: exports OTLP-only.
   * - When `logging.enabled` is true and `sink` is provided: fans out to both local sink and OTLP.
   */
  withLogging(sink?: LogSink | null): SignetLogger {
    return createLogger({
      identity: {
        serviceName: this.cfg.serviceName,
        serviceVersion: this.cfg.serviceVersion,
        instanceId: this.cfg.instanceId,
        environment: this.cfg.environment,
        namespace: this.resolvedNamespace,
      },
      sink: sink ?? null,
      loggerProvider: this._loggerProvider,
      otlpLevel: this.cfg.logging.level ?? 'info',
    });
  }

  /**
   * Flushes and shuts down all providers in reverse initialization order
   * (so logging flushes last). Repeated calls return the same promise.
   */
  close(options: CloseOptions = {}): Promise<void> {
    if (!this.closePromise) {
      const timeoutMs = options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
      this.closePromise = runWithTimeout(async () => {
        const errors: unknown[] = [];
        for (let i = this.cleanups.length - 1; i >= 0; i--) {
          try {
            await this.cleanups[i]!();
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length === 1) {
          throw errors[0];
        }
        if (errors.length > 1) {
          throw new AggregateError(errors, 'signet: multiple errors while closing providers');
        }
      }, timeoutMs);
    }
    return this.closePromise;
  }
}

/**
 * Initializes enabled observability signals (metrics, tracing, logging).
 * Global OTel providers and the W3C propagator are registered only after all
 * enabled signals initialize successfully. If any provider fails to initialize,
 * previously created resources are cleaned up before rethrowing.
 */
function initWithEnv(input: SignetConfig, env?: NodeJS.ProcessEnv): Signet {
  const headers = resolveHeaders(input.otlpHeaders);
  const clonedTls = input.otlpTls ? cloneTLSConfig(input.otlpTls) : undefined;
  const instanceId = input.instanceId?.trim() || hostname();

  const cfg: ResolvedSignetConfig = {
    serviceName: input.serviceName,
    ...(input.serviceVersion !== undefined ? { serviceVersion: input.serviceVersion } : {}),
    instanceId,
    ...(input.environment !== undefined ? { environment: input.environment } : {}),
    ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    ...(input.resourceAttributes !== undefined
      ? { resourceAttributes: { ...input.resourceAttributes } }
      : {}),
    ...(input.otlpEndpoint !== undefined ? { otlpEndpoint: input.otlpEndpoint } : {}),
    ...(clonedTls !== undefined ? { otlpTls: clonedTls } : {}),
    ...(headers !== undefined ? { otlpHeaders: headers } : {}),
    ...(input.forceContextManager !== undefined
      ? { forceContextManager: input.forceContextManager }
      : {}),
    ...(input.replaceGlobalProviders !== undefined
      ? { replaceGlobalProviders: input.replaceGlobalProviders }
      : {}),
    metrics: { ...(input.metrics ?? {}) } as MetricsConfig,
    tracing: { ...(input.tracing ?? {}) } as TracingConfig,
    logging: { ...(input.logging ?? {}) } as LoggingConfig,
  };

  const sharedTransport = validateConfig(cfg);

  const health = createHealthHandler();
  const cleanups: CleanupFn[] = [];

  const cleanupOnError = () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        const result = cleanups[i]!();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => {});
        }
      } catch {
        // Ignore cleanup errors during rollback.
      }
    }
  };

  let loggerProvider: LoggerProvider | undefined;
  let meterProvider: MeterProvider | undefined;
  let tracerProvider: TracerProvider | undefined;

  try {
    const resource = buildResource(cfg, env);
    const rawNs = resource.attributes['k8s.namespace.name'];
    const resolvedNamespace = typeof rawNs === 'string' && rawNs.trim() ? rawNs.trim() : undefined;

    // --- Logging (registered first so close() flushes logs last) ---
    if (cfg.logging.enabled) {
      const { provider, config: resolved } = createLoggerProviderWithConfig(resource, {
        otlpEndpoint: cfg.otlpEndpoint!,
        otlpHeaders: cfg.otlpHeaders,
        tls: cfg.otlpTls,
        resolvedTransport: sharedTransport,
        exportIntervalMs: cfg.logging.exportIntervalMs,
        maxBatchSize: cfg.logging.maxBatchSize,
        maxQueueSize: cfg.logging.maxQueueSize,
      });
      cfg.logging = {
        ...cfg.logging,
        enabled: true,
        exportIntervalMs: resolved.exportIntervalMs,
        maxBatchSize: resolved.maxBatchSize,
        maxQueueSize: resolved.maxQueueSize,
        level: cfg.logging.level ?? 'info',
      };
      loggerProvider = provider;
      cleanups.push(() => provider.shutdown());
    }

    // --- Metrics ---
    if (cfg.metrics.enabled) {
      const { provider, config: resolved } = createMeterProviderWithConfig(resource, {
        otlpEndpoint: cfg.otlpEndpoint,
        otlpHeaders: cfg.otlpHeaders,
        tls: cfg.otlpTls,
        resolvedTransport: sharedTransport,
        pushIntervalMs: cfg.metrics.pushIntervalMs,
        readers: cfg.metrics.readers,
        views: cfg.metrics.views,
      });
      cfg.metrics = {
        ...cfg.metrics,
        enabled: true,
        pushIntervalMs: resolved.pushIntervalMs,
      };
      meterProvider = provider;
      cleanups.push(() => provider.shutdown());

      const runtimeMeter = provider.getMeter(cfg.serviceName, cfg.serviceVersion);
      const runtimeHandle = registerRuntimeMetrics(runtimeMeter);
      cleanups.push(() => runtimeHandle.stop());

      const heartbeatHandle = registerHeartbeat(runtimeMeter);
      cleanups.push(() => heartbeatHandle.stop());
    }

    // --- Tracing ---
    if (cfg.tracing.enabled) {
      const { provider, config: resolved } = createTracerProviderWithConfig(resource, {
        otlpEndpoint: cfg.otlpEndpoint!,
        otlpHeaders: cfg.otlpHeaders,
        tls: cfg.otlpTls,
        resolvedTransport: sharedTransport,
        sampleRatio: cfg.tracing.sampleRatio,
        ignoreRemoteParentSampling: cfg.tracing.ignoreRemoteParentSampling,
        batchTimeoutMs: cfg.tracing.batchTimeoutMs,
        maxBatchSize: cfg.tracing.maxBatchSize,
        maxQueueSize: cfg.tracing.maxQueueSize,
      });
      cfg.tracing = {
        ...cfg.tracing,
        enabled: true,
        sampleRatio: resolved.sampleRatio,
        ignoreRemoteParentSampling: resolved.ignoreRemoteParentSampling,
        propagateBaggage: Boolean(cfg.tracing.propagateBaggage),
        batchTimeoutMs: resolved.batchTimeoutMs,
        maxBatchSize: resolved.maxBatchSize,
        maxQueueSize: resolved.maxQueueSize,
      };
      tracerProvider = provider;
      cleanups.push(() => provider.shutdown());
    }

    // --- Global registration: only after all enabled providers succeeded ---
    const replaceGlobals = Boolean(cfg.replaceGlobalProviders);
    ensureContextManager(cfg.forceContextManager);
    if (meterProvider) {
      const cleanupGlobal = registerGlobalMeterProvider(meterProvider, replaceGlobals);
      if (cleanupGlobal) {
        cleanups.push(cleanupGlobal);
      }
    }
    if (tracerProvider) {
      const cleanupGlobalTracer = registerGlobalTracerProvider(tracerProvider, replaceGlobals);
      if (cleanupGlobalTracer) {
        cleanups.push(cleanupGlobalTracer);
      }
      const propagator = cfg.tracing.propagateBaggage
        ? new CompositePropagator({
            propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
          })
        : new W3CTraceContextPropagator();
      const cleanupGlobalPropagator = registerGlobalPropagator(propagator, replaceGlobals);
      if (cleanupGlobalPropagator) {
        cleanups.push(cleanupGlobalPropagator);
      }
    }
    if (loggerProvider) {
      const cleanupGlobalLogger = registerGlobalLoggerProvider(loggerProvider, replaceGlobals);
      if (cleanupGlobalLogger) {
        cleanups.push(cleanupGlobalLogger);
      }
    }

    return new Signet({
      cfg,
      resolvedNamespace,
      meterProvider,
      tracerProvider,
      loggerProvider,
      health,
      cleanups,
    });
  } catch (err) {
    cleanupOnError();
    throw err;
  }
}

/**
 * Initializes enabled observability signals (metrics, tracing, logging).
 * Global OTel providers and the W3C propagator are registered only after all
 * enabled signals initialize successfully. If any provider fails to initialize,
 * previously created resources are cleaned up before rethrowing.
 */
export function init(input: SignetConfig): Signet {
  return initWithEnv(input);
}

/**
 * Convenience wrapper that resolves `SignetConfig` from environment variables
 * via `configFromEnv()` and initializes Signet in one call.
 */
export function initFromEnv(
  overrides?: ConfigFromEnvOverrides,
  env?: NodeJS.ProcessEnv,
): Signet {
  return initWithEnv(configFromEnv(overrides, env), env);
}
