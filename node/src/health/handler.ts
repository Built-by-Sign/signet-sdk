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
  /**
   * Whether `/readyz` HTTP responses include raw checker `Error.message` details.
   * Defaults to `false`, replacing failure messages with `'unhealthy'` in HTTP
   * responses to avoid leaking internal topology or driver error details.
   */
  exposeErrorDetails?: boolean;
  /**
   * Optional callback invoked whenever a readiness checker throws or times out
   * (useful for logging detailed errors internally without exposing them on `/readyz`).
   */
  onCheckError?: (name: string, error: unknown) => void;
}

export interface ReadinessResult {
  ok: boolean;
  statusCode: 200 | 503;
  checks: Record<string, string>;
}

const DEFAULT_READY_TIMEOUT_MS = 5000;
const REDACTED_CHECK_FAILURE = 'unhealthy';

export class HealthHandler {
  private readonly checkers = new Map<string, HealthChecker>();
  private readonly readyTimeoutMs: number;
  private readonly exposeErrorDetails: boolean;
  private readonly onCheckError?: (name: string, error: unknown) => void;
  private inFlightReady?: Promise<ReadinessResult>;

  constructor(options: HealthHandlerOptions = {}) {
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.exposeErrorDetails = options.exposeErrorDetails ?? false;
    this.onCheckError = options.onCheckError;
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
            const reason =
              signal.reason instanceof Error
                ? signal.reason
                : new Error(String(signal.reason ?? 'aborted'));
            this.notifyCheckError(name, reason);
            return [name, reason.message, false];
          }
          try {
            await runCheckerWithAbort(checker, signal);
            return [name, 'ok', true];
          } catch (err) {
            this.notifyCheckError(name, err);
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

  private notifyCheckError(name: string, err: unknown): void {
    if (!this.onCheckError) {
      return;
    }
    try {
      this.onCheckError(name, err);
    } catch {
      // Never let error reporting break health probe evaluation.
    }
  }

  private runSharedReadyCheck(): Promise<ReadinessResult> {
    if (!this.inFlightReady) {
      const pending = this.checkReady().finally(() => {
        if (this.inFlightReady === pending) {
          this.inFlightReady = undefined;
        }
      });
      this.inFlightReady = pending;
    }
    return this.inFlightReady;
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

  /**
   * Node `http` request listener for `/readyz`.
   * Coalesces concurrent in-flight readiness probes to prevent dependency amplification
   * and redacts raw error messages unless `exposeErrorDetails: true` is set.
   */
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
        const result = await awaitWithAbort(this.runSharedReadyCheck(), controller.signal);
        if (res.writableEnded) {
          return;
        }
        const body = this.exposeErrorDetails ? result.checks : redactReadinessChecks(result.checks);
        res.statusCode = result.statusCode;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
      } catch {
        // Request was aborted before response completed.
      } finally {
        res.off('close', onClose);
      }
    };
  }
}

function redactReadinessChecks(checks: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [name, status] of Object.entries(checks)) {
    redacted[name] = status === 'ok' ? 'ok' : REDACTED_CHECK_FAILURE;
  }
  return redacted;
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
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
