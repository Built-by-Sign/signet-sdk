import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { context as otelContext, trace } from '@opentelemetry/api';
import { createJSONSink, init, type Signet } from '../src/index.js';
import {
  createNestLogger,
  setupNestApp,
  withSignet,
  type NestExpressAppLike,
  type NestLoggerService,
} from '../src/contrib/nestjs/index.js';
import type { ExpressMiddleware, ExpressRequestLike, ExpressResponseLike } from '../src/contrib/express/index.js';

class FakeResponse extends EventEmitter implements ExpressResponseLike {
  statusCode = 200;
  writableEnded = false;

  finish(statusCode = 200): void {
    this.statusCode = statusCode;
    this.writableEnded = true;
    this.emit('finish');
  }
}

describe('contrib/nestjs', () => {
  const instances: Signet[] = [];

  afterEach(async () => {
    while (instances.length > 0) {
      await instances.pop()!.close();
    }
  });

  it('adapts NestJS LoggerService calls with context, stack, and active trace correlation', () => {
    const obs = init({
      serviceName: 'nest-demo',
      serviceVersion: '1.0.0',
      instanceId: 'nest-1',
      environment: 'staging',
    });
    instances.push(obs);

    const lines: string[] = [];
    const signetLogger = obs.withLogging(
      createJSONSink({ level: 'debug', write: (line) => lines.push(line) }),
    );
    const nestLogger = createNestLogger(signetLogger);

    const ctx = trace.setSpanContext(otelContext.active(), {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: 1,
    });

    otelContext.with(ctx, () => {
      nestLogger.log('Application started', 'NestApplication');
      nestLogger.warn('Cache miss', { key: 'user:1' }, 'CacheService');
      nestLogger.error(
        'Failed to settle',
        'Error: boom\n    at settle (/app/src/service.ts:10:5)',
        'SettlementService',
      );
      nestLogger.debug?.('debug details', 'DebugCtx');
    });

    expect(lines).toHaveLength(4);

    const logRecord = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(logRecord['msg']).toBe('Application started');
    expect(logRecord['context']).toBe('NestApplication');
    expect(logRecord['service.name']).toBe('nest-demo');
    expect(logRecord['trace.id']).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(logRecord['span.id']).toBe('b7ad6b7169203331');

    const warnRecord = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(warnRecord['level']).toBe('WARN');
    expect(warnRecord['context']).toBe('CacheService');
    expect(warnRecord['key']).toBe('user:1');

    const errorRecord = JSON.parse(lines[2]!) as Record<string, unknown>;
    expect(errorRecord['level']).toBe('ERROR');
    expect(errorRecord['context']).toBe('SettlementService');
    expect(String(errorRecord['stack'])).toContain('at settle');
  });

  it('setupNestApp wires logger, Express middleware, and shutdown hooks', () => {
    const obs = init({ serviceName: 'nest-setup-svc' });
    instances.push(obs);

    let registeredLogger: NestLoggerService | undefined;
    let shutdownHooksEnabled = false;
    const middlewares: ExpressMiddleware[] = [];

    const fakeApp: NestExpressAppLike = {
      use(...args: unknown[]) {
        if (typeof args[0] === 'function') {
          middlewares.push(args[0] as ExpressMiddleware);
        }
      },
      useLogger(logger: NestLoggerService) {
        registeredLogger = logger;
      },
      enableShutdownHooks() {
        shutdownHooksEnabled = true;
      },
    };

    const lines: string[] = [];
    const result = setupNestApp(fakeApp, obs, {
      logSink: createJSONSink({ write: (l) => lines.push(l) }),
      registerShutdownSignals: false,
    });

    expect(shutdownHooksEnabled).toBe(true);
    expect(registeredLogger).toBeDefined();
    expect(middlewares).toHaveLength(1);

    registeredLogger!.log('booted', 'Bootstrap');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)['msg']).toBe('booted');

    // Middleware runs cleanly without throwing
    const req: ExpressRequestLike = { method: 'GET', originalUrl: '/api/ping', headers: {} };
    const res = new FakeResponse();
    let called = false;
    middlewares[0]!(req, res, () => {
      called = true;
      res.finish(200);
    });
    expect(called).toBe(true);

    result.disposeSignals();
  });

  it('setupNestApp avoids enabling Nest shutdown hooks by default when registerShutdownSignals is true', () => {
    const obs = init({ serviceName: 'nest-signals-svc' });
    instances.push(obs);

    let shutdownHooksEnabled = false;
    const fakeApp: NestExpressAppLike = {
      use() {},
      useLogger() {},
      enableShutdownHooks() {
        shutdownHooksEnabled = true;
      },
    };

    const result = setupNestApp(fakeApp, obs, {
      logSink: false,
      registerShutdownSignals: true,
    });
    try {
      expect(shutdownHooksEnabled).toBe(false);
    } finally {
      result.disposeSignals();
    }
  });

  it('withSignet initializes Signet before createApp, wires setupNestApp, and mounts readinessChecks', async () => {
    const order: string[] = [];
    const mountedGetPaths: string[] = [];
    const lines: string[] = [];

    const fakeApp: NestExpressAppLike & { tag: string } = {
      tag: 'typed-app',
      use() {},
      getHttpAdapter() {
        return {
          get(path: string) {
            mountedGetPaths.push(path);
          },
        };
      },
      useLogger() {
        order.push('useLogger');
      },
    };

    const result = await withSignet(
      (obs) => {
        order.push(`createApp:${obs.config().serviceName}`);
        return fakeApp;
      },
      {
        serviceName: 'one-call-svc',
        serviceVersion: '1.2.3',
        environment: 'staging',
        env: {},
        logSink: createJSONSink({ write: (l) => lines.push(l) }),
        registerShutdownSignals: false,
        readinessChecks: {
          db: async () => {},
        },
      },
    );
    instances.push(result.obs);

    expect(result.app.tag).toBe('typed-app');
    expect(result.obs.config().serviceName).toBe('one-call-svc');
    expect(result.obs.config().serviceVersion).toBe('1.2.3');
    expect(result.obs.config().environment).toBe('staging');
    expect(order).toEqual(['createApp:one-call-svc', 'useLogger']);
    expect(mountedGetPaths).toEqual(['/healthz', '/readyz']);

    const ready = await result.obs.healthHandler().checkReady();
    expect(ready).toEqual({ ok: true, statusCode: 200, checks: { db: 'ok' } });

    result.logger?.info('booted via withSignet');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)['service.name']).toBe('one-call-svc');

    result.disposeSignals();
  });

  it('withSignet cleans up Signet if createApp rejects', async () => {
    let createdObs: Signet | undefined;
    await expect(
      withSignet(
        async (obs) => {
          createdObs = obs;
          throw new Error('module init failed');
        },
        {
          serviceName: 'failing-svc',
          env: {},
          registerShutdownSignals: false,
        },
      ),
    ).rejects.toThrow('module init failed');

    expect(createdObs).toBeDefined();
    // Calling close again after internal cleanup must be a safe no-op
    await expect(createdObs!.close()).resolves.toBeUndefined();
  });

  it('setupNestApp mountHealthRoutes matches only exact GET paths and passes subpaths/non-GET through to next()', async () => {
    const obs = init({ serviceName: 'nest-probe-exact-svc' });
    instances.push(obs);

    type MiddlewareFn = (
      req: { method?: string; url?: string; originalUrl?: string },
      res: {
        statusCode: number;
        writableEnded: boolean;
        body?: string;
        setHeader(k: string, v: string): void;
        end(chunk?: string): void;
        once(event: string, fn: () => void): void;
        off(event: string, fn: () => void): void;
      },
      next: () => void,
    ) => void;

    const middlewares: MiddlewareFn[] = [];
    const fakeApp: NestExpressAppLike = {
      use(...args: unknown[]) {
        if (typeof args[0] === 'function') {
          middlewares.push(args[0] as MiddlewareFn);
        }
      },
    };

    const result = setupNestApp(fakeApp, obs, {
      logSink: false,
      mountHealthRoutes: true,
      livePath: '/custom/live',
      readyPath: '/custom/ready',
      registerShutdownSignals: false,
    });
    result.disposeSignals();

    // First two middlewares are live & ready probes (fallback path when getHttpAdapter is absent)
    const runProbes = async (method: string, url: string) => {
      let body: string | undefined;
      let statusCode = 0;
      let nextReached = false;
      const res = {
        get statusCode() {
          return statusCode;
        },
        set statusCode(v: number) {
          statusCode = v;
        },
        writableEnded: false,
        setHeader() {},
        end(chunk?: string) {
          body = chunk;
          this.writableEnded = true;
        },
        once() {},
        off() {},
      };
      const req = { method, url, originalUrl: url };
      await new Promise<void>((resolve) => {
        middlewares[0]!(req, res, () => {
          middlewares[1]!(req, res, () => {
            nextReached = true;
            resolve();
          });
        });
        setTimeout(resolve, 20);
      });
      return { statusCode, body, nextReached };
    };

    const exactLive = await runProbes('GET', '/custom/live?probe=1');
    expect(exactLive.nextReached).toBe(false);
    expect(exactLive.statusCode).toBe(200);
    expect(JSON.parse(exactLive.body!)).toEqual({ status: 'ok' });

    const exactReady = await runProbes('GET', '/custom/ready');
    expect(exactReady.nextReached).toBe(false);
    expect(exactReady.statusCode).toBe(200);
    expect(JSON.parse(exactReady.body!)).toEqual({});

    // Subpath and non-GET requests must NOT be intercepted
    const postSubpath = await runProbes('POST', '/custom/ready/manage');
    expect(postSubpath.nextReached).toBe(true);
    expect(postSubpath.body).toBeUndefined();

    const getSubpath = await runProbes('GET', '/custom/live/details');
    expect(getSubpath.nextReached).toBe(true);

    const postExact = await runProbes('POST', '/custom/ready');
    expect(postExact.nextReached).toBe(true);
  });

  it('createNestLogger tolerates throwing getters on metadata objects and Error.message', () => {
    const obs = init({ serviceName: 'nest-throwing-getter-svc' });
    instances.push(obs);

    const lines: string[] = [];
    const nestLogger = createNestLogger(
      obs.withLogging(createJSONSink({ write: (line) => lines.push(line) })),
    );

    const hostileMeta: Record<string, unknown> = { safe: 'ok' };
    Object.defineProperty(hostileMeta, 'bad', {
      enumerable: true,
      get() {
        throw new Error('meta getter boom');
      },
    });

    const hostileErr = new Error('orig');
    Object.defineProperty(hostileErr, 'message', {
      get() {
        throw new Error('error message getter boom');
      },
    });

    expect(() => nestLogger.log('with hostile meta', hostileMeta, 'TestCtx')).not.toThrow();
    expect(() => nestLogger.error(hostileErr, 'ErrCtx')).not.toThrow();

    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first['safe']).toBe('ok');
    expect(first['bad']).toBe('[Unserializable]');
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(second['msg']).toBe('[Unserializable]');
  });
});
