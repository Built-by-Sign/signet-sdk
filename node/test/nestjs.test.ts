import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { context as otelContext, trace } from '@opentelemetry/api';
import { createJSONSink, init, type Signet } from '../src/index.js';
import {
  createNestLogger,
  setupNestApp,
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
});
