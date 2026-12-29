import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHealthHandler } from '../src/health/handler.js';

async function startServer(
  handler: ReturnType<typeof createHealthHandler>,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      handler.liveHandler()(req, res);
      return;
    }
    if (req.url === '/readyz') {
      void handler.readyHandler()(req, res);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('health', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('returns 200 on /healthz and aggregates checkers on /readyz', async () => {
    const health = createHealthHandler();
    health.register('db', async () => {});
    health.register('cache', () => {});

    const { server, baseUrl } = await startServer(health);
    servers.push(server);

    const liveRes = await fetch(`${baseUrl}/healthz`);
    expect(liveRes.status).toBe(200);
    expect(await liveRes.json()).toEqual({ status: 'ok' });

    const readyRes = await fetch(`${baseUrl}/readyz`);
    expect(readyRes.status).toBe(200);
    expect(await readyRes.json()).toEqual({ db: 'ok', cache: 'ok' });

    health.register('db', async () => {
      throw new Error('connection refused 10.0.0.5:5432');
    });
    const degradedRes = await fetch(`${baseUrl}/readyz`);
    expect(degradedRes.status).toBe(503);
    expect(await degradedRes.json()).toEqual({
      db: 'unhealthy',
      cache: 'ok',
    });
  });

  it('exposes raw error details only when exposeErrorDetails is true and reports via onCheckError', async () => {
    const reported: Array<{ name: string; message: string }> = [];
    const health = createHealthHandler({
      exposeErrorDetails: true,
      onCheckError: (name, err) => {
        reported.push({
          name,
          message: err instanceof Error ? err.message : String(err),
        });
      },
    });
    health.register('db', async () => {
      throw new Error('connection refused');
    });
    health.register('cache', () => {});

    const { server, baseUrl } = await startServer(health);
    servers.push(server);

    const res = await fetch(`${baseUrl}/readyz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      db: 'connection refused',
      cache: 'ok',
    });
    expect(reported).toEqual([{ name: 'db', message: 'connection refused' }]);
  });

  it('coalesces concurrent /readyz requests into a single in-flight probe', async () => {
    let probeCalls = 0;
    const health = createHealthHandler();
    health.register('db', async () => {
      probeCalls++;
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    const { server, baseUrl } = await startServer(health);
    servers.push(server);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => fetch(`${baseUrl}/readyz`)),
    );
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ db: 'ok' });
    }
    expect(probeCalls).toBe(1);
  });

  it('enforces readyTimeoutMs when a checker hangs', async () => {
    const health = createHealthHandler({ readyTimeoutMs: 50 });
    health.register('slow', async (signal) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('checker aborted'));
          },
          { once: true },
        );
      });
    });

    const result = await health.checkReady();
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(503);
    expect(result.checks.slow).toBeTruthy();
  });

  it('runs readiness checkers concurrently rather than sequentially', async () => {
    const health = createHealthHandler({ readyTimeoutMs: 120 });
    health.register('dep-a', async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    health.register('dep-b', async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    health.register('dep-c', async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const result = await health.checkReady();
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.checks).toEqual({
      'dep-a': 'ok',
      'dep-b': 'ok',
      'dep-c': 'ok',
    });
  });

  it('does not falsely abort /readyz when upstream middleware consumes req stream', async () => {
    const health = createHealthHandler();
    health.register('db', async (signal) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (signal.aborted) {
            reject(new Error('unexpectedly aborted'));
          } else {
            resolve();
          }
        }, 30);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      });
    });

    const server = createServer((req, res) => {
      // Simulates Express/NestJS body-parser or middleware draining req
      req.resume();
      void health.readyHandler()(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const { port } = server.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ db: 'ok' });
  });
});
