import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConfigFromEnvOverrides } from '../../config.js';
import type { HealthChecker } from '../../health/handler.js';
import { createJSONSink, type JSONSinkOptions, type LogSink, type SignetLogger } from '../../logging/logger.js';
import { initFromEnv, type Signet } from '../../signet.js';
import {
  createExpressMiddleware,
  type ExpressMiddleware,
  type ExpressMiddlewareOptions,
} from '../express/middleware.js';
import { createNestLogger, type NestLoggerOptions, type NestLoggerService } from './logger.js';

/**
 * Structural subset of `INestApplication` (compatible with Nest 9 / 10 / 11 / 12
 * using `@nestjs/platform-express` without depending on `@nestjs/common`).
 */
export interface NestExpressAppLike {
  use(...args: unknown[]): unknown;
  useLogger?(logger: NestLoggerService): unknown;
  enableShutdownHooks?(): unknown;
  close?(): Promise<void>;
}

export interface SetupNestAppOptions {
  /** Options forwarded to the Express tracing/metrics middleware. */
  express?: ExpressMiddlewareOptions;
  /**
   * Local log sink passed to `obs.withLogging(sink)`:
   * - omit / `undefined`: uses `createJSONSink()` (stdout JSON + OTLP if enabled)
   * - `null`: OTLP-only mode (requires `logging.enabled === true`)
   * - `false`: do not call `app.useLogger(...)`
   * - `LogSink`: use the supplied sink
   */
  logSink?: LogSink | null | false;
  /** Options used when creating the default JSON sink. */
  jsonSinkOptions?: JSONSinkOptions;
  /** Options forwarded to `createNestLogger()`. */
  nestLogger?: NestLoggerOptions;
  /**
   * Whether to mount `/healthz` and `/readyz` routes via `app.use(...)`.
   * Defaults to `false` so existing `@nestjs/terminus` health endpoints are untouched.
   */
  mountHealthRoutes?: boolean;
  /** Custom liveness path when `mountHealthRoutes` is true. Defaults to `'/healthz'`. */
  livePath?: string;
  /** Custom readiness path when `mountHealthRoutes` is true. Defaults to `'/readyz'`. */
  readyPath?: string;
  /**
   * Whether to register `SIGINT` / `SIGTERM` handlers to close the Nest app and
   * flush Signet providers cleanly. Defaults to `true`.
   *
   * When `true`, `setupNestApp` owns the shutdown signal orchestration so Nest's
   * built-in signal listener (`enableShutdownHooks`) is NOT enabled unless
   * explicitly requested (`enableShutdownHooks: true`), preventing duplicate
   * concurrent `app.close()` calls on `SIGINT`/`SIGTERM`.
   */
  registerShutdownSignals?: boolean;
  /**
   * Calls `app.enableShutdownHooks()` when available.
   * Defaults to `!registerShutdownSignals` so Nest does not race with Signet's
   * signal handler when `registerShutdownSignals` is enabled.
   */
  enableShutdownHooks?: boolean;
  /**
   * Whether the `SIGINT` / `SIGTERM` handler calls `process.exit()` after closing
   * the Nest app and flushing Signet providers. Defaults to `false` so Node exits
   * naturally once handles drain (with `process.exitCode` set on error).
   */
  exitOnSignal?: boolean;
}

export interface NestSignetSetupResult {
  logger?: SignetLogger;
  nestLogger?: NestLoggerService;
  middleware: ExpressMiddleware;
  /** Removes registered process signal listeners (useful in tests). */
  disposeSignals: () => void;
}

/**
 * One-call helper that wires a Signet instance into a NestJS Express application:
 * 1. Installs the Express `SPAN_KIND_SERVER` tracing/metrics middleware
 * 2. Bridges NestJS logging to Signet (`app.useLogger(...)`)
 * 3. Optionally mounts `/healthz` and `/readyz`
 * 4. Enables shutdown hooks and flushes Signet telemetry on `SIGINT`/`SIGTERM`
 */
export function setupNestApp(
  app: NestExpressAppLike,
  obs: Signet,
  options: SetupNestAppOptions = {},
): NestSignetSetupResult {
  const {
    express: expressOpts,
    logSink,
    jsonSinkOptions,
    nestLogger: nestLoggerOpts,
    mountHealthRoutes = false,
    livePath = '/healthz',
    readyPath = '/readyz',
    registerShutdownSignals = true,
    enableShutdownHooks = !registerShutdownSignals,
    exitOnSignal = false,
  } = options;

  let logger: SignetLogger | undefined;
  let nestLogger: NestLoggerService | undefined;

  if (logSink !== false) {
    const resolvedSink = logSink === undefined ? createJSONSink(jsonSinkOptions) : logSink;
    logger = obs.withLogging(resolvedSink);
    nestLogger = createNestLogger(logger, nestLoggerOpts);
    app.useLogger?.(nestLogger);
  }

  if (mountHealthRoutes) {
    const health = obs.healthHandler();
    const live = health.liveHandler();
    const ready = health.readyHandler();
    app.use(livePath, (req: IncomingMessage, res: ServerResponse) => live(req, res));
    app.use(readyPath, (req: IncomingMessage, res: ServerResponse) => void ready(req, res));
  }

  const ignorePaths = [
    ...(expressOpts?.ignorePaths ?? ['/healthz', '/readyz']),
    ...(mountHealthRoutes ? [livePath, readyPath] : []),
  ];

  const middleware = createExpressMiddleware({
    scopeName: obs.config().serviceName,
    ...(obs.tracerProvider()
      ? { tracer: obs.tracerProvider()!.getTracer(obs.config().serviceName, obs.config().serviceVersion) }
      : {}),
    ...(obs.meterProvider()
      ? { meter: obs.meterProvider()!.getMeter(obs.config().serviceName, obs.config().serviceVersion) }
      : {}),
    ...expressOpts,
    ignorePaths,
  });

  app.use(middleware);

  if (enableShutdownHooks) {
    app.enableShutdownHooks?.();
  }

  let shuttingDown = false;
  const disposeSignals = () => {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  const onSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    disposeSignals();
    logger?.info('received shutdown signal, flushing telemetry', { signal });
    void (async () => {
      let failed = false;
      try {
        await app.close?.();
      } catch (err) {
        failed = true;
        if (logger) {
          logger.error('error closing Nest application', { error: err });
        } else {
          console.error('signet: error closing Nest application', err);
        }
      }
      try {
        await obs.close();
      } catch (err) {
        failed = true;
        console.error('signet: error closing observability providers', err);
      }
      if (failed) {
        process.exitCode = 1;
      }
      if (exitOnSignal) {
        process.exit(failed ? 1 : 0);
      }
    })();
  };

  const onSigInt = () => onSignal('SIGINT');
  const onSigTerm = () => onSignal('SIGTERM');

  if (registerShutdownSignals) {
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }

  return {
    logger,
    nestLogger,
    middleware,
    disposeSignals,
  };
}

export interface WithSignetOptions extends SetupNestAppOptions {
  /**
   * Additional Signet / OpenTelemetry configuration overrides passed to `initFromEnv()`.
   * Common fields (`serviceName`, `serviceVersion`, `environment`, `namespace`) can
   * also be set directly at the top level of `WithSignetOptions`.
   */
  signet?: ConfigFromEnvOverrides;
  /** Shorthand for `signet.serviceName`. Falls back to `OTEL_SERVICE_NAME` / `SIGNET_SERVICE_NAME`. */
  serviceName?: string;
  /** Shorthand for `signet.serviceVersion`. Falls back to `OTEL_SERVICE_VERSION` / `SIGNET_SERVICE_VERSION`. */
  serviceVersion?: string;
  /** Shorthand for `signet.environment`. Falls back to `OTEL_ENVIRONMENT` / `APP_ENV` / `NODE_ENV`. */
  environment?: string;
  /** Shorthand for `signet.namespace`. Falls back to `K8S_NAMESPACE_NAME` / `POD_NAMESPACE`. */
  namespace?: string;
  /** Custom environment map passed to `initFromEnv()` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Named readiness checkers registered on `obs.healthHandler()`.
   * When provided and non-empty, `mountHealthRoutes` defaults to `true` unless
   * explicitly set to `false`.
   */
  readinessChecks?: Record<string, HealthChecker>;
}

export interface WithSignetResult<TApp extends NestExpressAppLike> extends NestSignetSetupResult {
  app: TApp;
  obs: Signet;
}

/**
 * Single-call NestJS + Signet bootstrap wrapper:
 * 1. Calls `initFromEnv()` BEFORE `createApp()` so global OTel providers and context
 *    propagation are active during NestJS module construction (`onModuleInit`).
 * 2. Awaits `createApp(obs)` (typically `() => NestFactory.create(AppModule, { bufferLogs: true })`).
 * 3. Registers any `readinessChecks` and wires logging, Express tracing/metrics,
 *    optional `/healthz` + `/readyz` routes, and graceful shutdown via `setupNestApp()`.
 * 4. Cleans up Signet providers automatically if `createApp()` or setup throws.
 */
export async function withSignet<TApp extends NestExpressAppLike>(
  createApp: (obs: Signet) => TApp | Promise<TApp>,
  options: WithSignetOptions = {},
): Promise<WithSignetResult<TApp>> {
  const {
    signet,
    serviceName,
    serviceVersion,
    environment,
    namespace,
    env,
    readinessChecks,
    mountHealthRoutes,
    ...setupOptions
  } = options;

  const signetOverrides: ConfigFromEnvOverrides = {
    ...signet,
    ...(serviceName !== undefined ? { serviceName } : {}),
    ...(serviceVersion !== undefined ? { serviceVersion } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
  };

  const obs = initFromEnv(signetOverrides, env);

  try {
    const app = await createApp(obs);

    const checkEntries = readinessChecks ? Object.entries(readinessChecks) : [];
    if (checkEntries.length > 0) {
      const health = obs.healthHandler();
      for (const [name, checker] of checkEntries) {
        health.register(name, checker);
      }
    }

    const resolvedMountHealthRoutes =
      mountHealthRoutes !== undefined ? mountHealthRoutes : checkEntries.length > 0;

    const setup = setupNestApp(app, obs, {
      ...setupOptions,
      mountHealthRoutes: resolvedMountHealthRoutes,
    });

    return {
      app,
      obs,
      ...setup,
    };
  } catch (err) {
    try {
      await obs.close();
    } catch {
      // Preserve the original bootstrap error.
    }
    throw err;
  }
}
