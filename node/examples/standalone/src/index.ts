import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  configFromEnv,
  createJSONSink,
  init,
  recordAppError,
} from '@built-by-sign/signet-sdk';
import {
  createExpressMiddleware,
  type ExpressRequestLike,
} from '@built-by-sign/signet-sdk/contrib/express';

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
  const cfg = configFromEnv({
    serviceName: process.env.OTEL_SERVICE_NAME || SERVICE_NAME,
    serviceVersion: SERVICE_VERSION,
    metrics: { pushIntervalMs: 1000 },
    tracing: { batchTimeoutMs: 500 },
    logging: { exportIntervalMs: 500 },
  });
  if (!cfg.environment) {
    cfg.environment = 'staging';
  }
  const obs = init(cfg);

  const logger = obs.withLogging(createJSONSink({ level: 'info' }));
  const health = obs.healthHandler();
  health.register('self', () => {});

  const httpMiddleware = createExpressMiddleware({
    scopeName: obs.config().serviceName,
  });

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

    const expressReq = req as IncomingMessage & ExpressRequestLike;
    httpMiddleware(expressReq, res, () => {
      void (async () => {
        if (url.pathname === '/') {
          expressReq.route = { path: '/' };
          writeJSON(res, 200, {
            service: obs.config().serviceName,
            endpoints: [
              'GET /hello?name=world',
              'GET /work?delay_ms=250',
              'GET /error',
            ],
          });
          return;
        }
        if (url.pathname === '/hello') {
          expressReq.route = { path: '/hello' };
          const name = url.searchParams.get('name') || 'world';
          logger.info('hello request', { name });
          writeJSON(res, 200, { message: `hello, ${name}` });
          return;
        }
        if (url.pathname === '/work') {
          expressReq.route = { path: '/work' };
          const delayMs = boundedDelay(url.searchParams.get('delay_ms'));
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          writeJSON(res, 200, { worked_for_ms: delayMs });
          return;
        }
        if (url.pathname === '/error') {
          expressReq.route = { path: '/error' };
          const err = new Error('example failure');
          recordAppError('DEMO_EXAMPLE_ERROR', err);
          logger.error('example failure', { error: err });
          writeJSON(res, 500, { error: 'example failure' });
          return;
        }
        writeJSON(res, 404, { error: 'not found' });
      })();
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
