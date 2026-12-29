# Signet Node.js / TypeScript SDK

`@built-by-sign/signet-sdk` adds OpenTelemetry metrics, distributed traces,
trace-correlated structured logs, Node.js runtime metrics, service heartbeats,
and health checks to Node.js / TypeScript services.

## Requirements

- Node.js 22.15+
- pnpm 10+ (for development in this repository)

## Quick start

### Environment-driven initialization (recommended)

```ts
import { createJSONSink, initFromEnv } from '@built-by-sign/signet-sdk';

const obs = initFromEnv({
  serviceName: 'my-service',
  serviceVersion: '0.1.0',
});

const logger = obs.withLogging(createJSONSink());
logger.info('ready');

// During graceful shutdown:
await obs.close();
```

### NestJS + Express quick integration

Zero runtime dependencies on `@nestjs/*` or `express` (compatible with Nest 9–12 and Express 4–5):

```ts
// src/main.ts — call initFromEnv BEFORE NestFactory.create
import { initFromEnv } from '@built-by-sign/signet-sdk';
import {
  createAxiosTraceInterceptor,
  recordAppError,
  setupNestApp,
} from '@built-by-sign/signet-sdk/contrib/nestjs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

const obs = initFromEnv({
  serviceName: 'my-nest-service',
  serviceVersion: '1.0.0',
});

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  setupNestApp(app, obs);

  // Optional: propagate W3C trace context on outbound Axios calls
  // axios.interceptors.request.use(createAxiosTraceInterceptor());

  // Inside exception filters, tag business error codes on the active span:
  // recordAppError('ORDER_NOT_FOUND', exception);

  await app.listen(3000, '0.0.0.0');
}
bootstrap();
```

> If the service also initializes `@sentry/nestjs` v9+, disable Sentry's own
> OpenTelemetry setup (`skipOpenTelemetrySetup: true`) and initialize Signet
> first (or pass `forceContextManager: true`) so both SDKs do not fight over
> global OpenTelemetry providers.

### Explicit configuration

```ts
import { createJSONSink, init, tlsConfigFromFiles } from '@built-by-sign/signet-sdk';

const obs = init({
  serviceName: 'my-service',
  serviceVersion: '0.1.0',
  environment: 'production',
  namespace: 'prod',
  otlpEndpoint: 'grpcs://collector.internal:4317',
  otlpTls: tlsConfigFromFiles({ caFile: '/etc/signet/ca.crt' }),
  otlpHeaders: { Authorization: `Bearer ${process.env.SIGNET_OTLP_API_KEY}` },
  metrics: { enabled: true },
  tracing: { enabled: true },
  logging: { enabled: true },
});
```

## Subpath exports

- `@built-by-sign/signet-sdk` — `init`, `initFromEnv`, `configFromEnv`, `Signet`, `tlsConfigFromFiles`, `recordAppError`, `injectTraceHeaders`, `createAxiosTraceInterceptor`, and re-exported helpers
- `@built-by-sign/signet-sdk/otlp` — `parseEndpoint`, `resolveTLS`, `resolveHeaders`
- `@built-by-sign/signet-sdk/tracing` — `createTracerProvider`, `extractTraceContext`, `injectTraceHeaders`, `createAxiosTraceInterceptor`
- `@built-by-sign/signet-sdk/metrics` — `createMeterProvider`
- `@built-by-sign/signet-sdk/logging` — `createLoggerProvider`, `createLogger`, `createJSONSink`, `getTraceLogFields`, standard log keys
- `@built-by-sign/signet-sdk/runtime` — `registerRuntimeMetrics`, `registerHeartbeat`
- `@built-by-sign/signet-sdk/health` — `HealthHandler`, `createHealthHandler`
- `@built-by-sign/signet-sdk/observable` — `createOp`, `withSpan`, `endSpan`, `recordAppError`
- `@built-by-sign/signet-sdk/contrib/express` — zero-dep Express 4/5 `SPAN_KIND_SERVER` middleware (`createExpressMiddleware`, `resolveExpressRoute`)
- `@built-by-sign/signet-sdk/contrib/nestjs` — zero-dep NestJS `LoggerService` adapter (`createNestLogger`) & one-call `setupNestApp`

## Development

```bash
cd node
pnpm install
pnpm typecheck
pnpm test
pnpm build
```
