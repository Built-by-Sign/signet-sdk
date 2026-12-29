import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * A readiness health checker. Resolves/returns normally when healthy,
 * or throws/rejects with an Error when unhealthy. Checkers should honor
 * `signal` so slow dependencies cannot hang `/readyz` indefinitely.
 */
export type HealthChecker = (signal: AbortSignal) => void | Promise<void>;

export interface HealthHandlerOptions {
  /**
   * Maximum time in milliseconds spent running readiness checkers.
   * Defaults to 5000ms. A non-positive value disables the timeout.
   */
  readyTimeoutMs?: number;
}

export interface ReadinessResult {
  ok: boolean;
  statusCode: 200 | 503;
  checks: Record<string, string>;
}

const DEFAULT_READY_TIMEOUT_MS = 5000;

export class HealthHandler {
  private readonly checkers = new Map<string, HealthChecker>();
  private readonly readyTimeoutMs: number;

  constructor(options: HealthHandlerOptions = {}) {
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  }

  /** Registers (or replaces) a named readiness checker. */
  register(name: string, checker: HealthChecker): void {
    this.checkers.set(name, checker);
  }

  /** Unregisters a named readiness checker. */
  unregister(name: string): void {
    this.checkers.delete(name);
  }

  /** Evaluates liveness (always healthy while the process is running). */
  checkLive(): { ok: true; statusCode: 200; body: { status: 'ok' } } {
    return {
      ok: true,
      statusCode: 200,
      body: { status: 'ok' },
    };
  }

  /** Runs all registered readiness checkers and aggregates the result. */
  async checkReady(parentSignal?: AbortSignal): Promise<ReadinessResult> {
    const snapshot = Array.from(this.checkers.entries());
    const signals: AbortSignal[] = [];
    if (parentSignal) {
      signals.push(parentSignal);
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timeoutController: AbortController | undefined;
    if (this.readyTimeoutMs > 0) {
      timeoutController = new AbortController();
      timeoutId = setTimeout(() => {
        timeoutController?.abort(new Error('health readiness check timed out'));
      }, this.readyTimeoutMs);
      timeoutId.unref?.();
      signals.push(timeoutController.signal);
    }

    const signal =
      signals.length === 0
        ? new AbortController().signal
        : signals.length === 1
          ? signals[0]!
          : AbortSignal.any(signals);

    const checks: Record<string, string> = {};
    let allOk = true;

    try {
      const results = await Promise.all(
        snapshot.map(async ([name, checker]): Promise<[string, string, boolean]> => {
          if (signal.aborted) {
            return [
              name,
              signal.reason instanceof Error
                ? signal.reason.message
                : String(signal.reason ?? 'aborted'),
              false,
            ];
          }
          try {
            await runCheckerWithAbort(checker, signal);
            return [name, 'ok', true];
          } catch (err) {
            return [name, err instanceof Error ? err.message : String(err), false];
          }
        }),
      );
      for (const [name, status, ok] of results) {
        checks[name] = status;
        if (!ok) {
          allOk = false;
        }
      }
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }

    return {
      ok: allOk,
      statusCode: allOk ? 200 : 503,
      checks,
    };
  }

  /** Node `http` request listener for `/healthz`. */
  liveHandler(): (req: IncomingMessage, res: ServerResponse) => void {
    return (_req, res) => {
      const live = this.checkLive();
      res.statusCode = live.statusCode;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(live.body));
    };
  }

  /** Node `http` request listener for `/readyz`. */
  readyHandler(): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    return async (_req, res) => {
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          controller.abort(new Error('request aborted'));
        }
      };
      res.once('close', onClose);
      try {
        const result = await this.checkReady(controller.signal);
        if (res.writableEnded) {
          return;
        }
        res.statusCode = result.statusCode;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result.checks));
      } finally {
        res.off('close', onClose);
      }
    };
  }
}

async function runCheckerWithAbort(checker: HealthChecker, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(String(signal.reason ?? 'aborted'));
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error(String(signal.reason ?? 'aborted')),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    await Promise.race([Promise.resolve().then(() => checker(signal)), abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export function createHealthHandler(options?: HealthHandlerOptions): HealthHandler {
  return new HealthHandler(options);
}
