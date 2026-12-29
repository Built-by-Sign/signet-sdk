# Signet Node.js / TypeScript SDK

`@built-by-sign/signet-sdk` adds OpenTelemetry metrics, distributed traces,
trace-correlated structured logs, Node.js runtime metrics, service heartbeats,
and health checks to Node.js / TypeScript services.

## Requirements

- Node.js 20+
- pnpm 10+ (for development in this repository)

## Quick start

```ts
import { createJSONSink, init } from '@built-by-sign/signet-sdk';

const obs = init({
  serviceName: 'my-service',
  serviceVersion: '0.1.0',
  environment: 'development',
  otlpEndpoint: 'grpc://localhost:4317',
  metrics: { enabled: true },
  tracing: { enabled: true },
  logging: { enabled: true },
});

const logger = obs.withLogging(createJSONSink());
logger.info('ready');

// During graceful shutdown:
await obs.close();
```

For TLS + Bearer authentication (Signet default Compose receiver), load the CA
with `tlsConfigFromFiles({ caFile })` and pass
`otlpHeaders: { Authorization: \`Bearer ${token}\` }`. See
[examples/standalone](examples/standalone/src/index.ts).

## Subpath exports

- `@built-by-sign/signet-sdk` — `init`, `Signet`, `tlsConfigFromFiles`, and re-exported helpers
- `@built-by-sign/signet-sdk/otlp` — `parseEndpoint`, `resolveTLS`, `resolveHeaders`
- `@built-by-sign/signet-sdk/tracing` — `createTracerProvider`
- `@built-by-sign/signet-sdk/metrics` — `createMeterProvider`
- `@built-by-sign/signet-sdk/logging` — `createLoggerProvider`, `createLogger`, `createJSONSink`, `getTraceLogFields`, standard log keys
- `@built-by-sign/signet-sdk/runtime` — `registerRuntimeMetrics`, `registerHeartbeat`
- `@built-by-sign/signet-sdk/health` — `HealthHandler`, `createHealthHandler`
- `@built-by-sign/signet-sdk/observable` — `createOp`, `withSpan`, `endSpan`

## Development

```bash
cd node
pnpm install
pnpm typecheck
pnpm test
pnpm build
```
