import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { metrics, trace } from '@opentelemetry/api';
import {
  createJSONSink,
  createOp,
  init,
  tlsConfigFromFiles,
} from '@built-by-sign/signet-sdk';

const SERVICE_NAME = 'node-standalone-demo';
const SERVICE_VERSION = '0.1.0';

function writeJSON(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function boundedDelay(raw: string | null): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 250;
  }
  return Math.min(Math.floor(parsed), 2000);
}

async function main(): Promise<void> {
  const endpoint = process.env.OTEL_ENDPOINT || 'grpcs://localhost:4317';
  const isSecure = endpoint.startsWith('https://') || endpoint.startsWith('grpcs://');
  const token = process.env.SIGNET_OTLP_API_KEY;
  const caFile = process.env.OTEL_EXPORTER_OTLP_CERTIFICATE;

  if (isSecure && !caFile) {
    throw new Error('OTEL_EXPORTER_OTLP_CERTIFICATE is required for TLS endpoints');
  }

  const obs = init({
    serviceName: process.env.OTEL_SERVICE_NAME || SERVICE_NAME,
    serviceVersion: SERVICE_VERSION,
    instanceId: hostname(),
    environment: process.env.OTEL_ENVIRONMENT || 'staging',
    otlpEndpoint: endpoint,
    ...(isSecure && caFile ? { otlpTls: tlsConfigFromFiles({ caFile }) } : {}),
    ...(token ? { otlpHeaders: { Authorization: `Bearer ${token}` } } : {}),
    metrics: { enabled: true, pushIntervalMs: 1000 },
    tracing: { enabled: true, batchTimeoutMs: 500 },
    logging: { enabled: process.env.SIGNET_OTLP_LOGGING !== 'false' },
  });

  const logger = obs.withLogging(createJSONSink({ level: 'info' }));
  const health = obs.healthHandler();
  health.register('self', () => {});

  const httpOp = createOp(
    metrics.getMeter(SERVICE_NAME, SERVICE_VERSION),
    trace.getTracer(SERVICE_NAME, SERVICE_VERSION),
    'demo_request',
    { metricLabels: ['route'] },
  );

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/healthz') {
      health.liveHandler()(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/readyz') {
      void health.readyHandler()(req, res);
      return;
    }

    void httpOp
      .observe(`HTTP ${req.method ?? 'GET'} ${url.pathname}`, { route: url.pathname }, async () => {
        if (url.pathname === '/') {
          writeJSON(res, 200, {
            service: SERVICE_NAME,
            endpoints: ['GET /hello?name=world', 'GET /work?delay_ms=250', 'GET /error'],
          });
          return;
        }
        if (url.pathname === '/hello') {
          const name = url.searchParams.get('name') || 'world';
          logger.info('hello request', { name });
          writeJSON(res, 200, { message: `hello, ${name}` });
          return;
        }
        if (url.pathname === '/work') {
          const delayMs = boundedDelay(url.searchParams.get('delay_ms'));
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          writeJSON(res, 200, { worked_for_ms: delayMs });
          return;
        }
        if (url.pathname === '/error') {
          logger.error('example failure');
          writeJSON(res, 500, { error: 'example failure' });
          throw new Error('example failure');
        }
        writeJSON(res, 404, { error: 'not found' });
      })
      .catch(() => {
        // Error already recorded on the span & metrics.
      });
  });

  const port = Number(process.env.PORT || 18080);
  const host = process.env.HOST || '127.0.0.1';

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  logger.info('listening', { addr: `${host}:${port}` });

  const shutdown = async (signal: string) => {
    logger.info('shutting down...', { signal });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await obs.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
