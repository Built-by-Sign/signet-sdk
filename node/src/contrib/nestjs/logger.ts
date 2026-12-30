import type { SignetLogger } from '../../logging/logger.js';

/**
 * Structural subset of NestJS `LoggerService` (compatible with Nest 9 / 10 / 11 / 12
 * without requiring `@nestjs/common` as a runtime dependency).
 */
export interface NestLoggerService {
  log(message: unknown, ...optionalParams: unknown[]): void;
  error(message: unknown, ...optionalParams: unknown[]): void;
  warn(message: unknown, ...optionalParams: unknown[]): void;
  debug?(message: unknown, ...optionalParams: unknown[]): void;
  verbose?(message: unknown, ...optionalParams: unknown[]): void;
  fatal?(message: unknown, ...optionalParams: unknown[]): void;
}

export interface NestLoggerOptions {
  /** Default context name when none is supplied by NestJS. */
  defaultContext?: string;
}

function formatMessage(message: unknown): string {
  if (typeof message === 'string') {
    return message;
  }
  if (message instanceof Error) {
    try {
      const msg = message.message;
      return typeof msg === 'string' ? msg : String(msg);
    } catch {
      return '[Unserializable]';
    }
  }
  try {
    return JSON.stringify(message);
  } catch {
    try {
      return String(message);
    } catch {
      return '[Unserializable]';
    }
  }
}

function safeCopyObjectFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  for (const key of keys) {
    if (key === '__proto__') {
      continue;
    }
    try {
      target[key] = source[key];
    } catch {
      target[key] = '[Unserializable]';
    }
  }
}

function isStackTraceString(value: unknown): value is string {
  return typeof value === 'string' && value.includes('\n') && /^\s*at\s+/m.test(value);
}

function parseNestParams(
  message: unknown,
  optionalParams: unknown[],
  isError: boolean,
  defaultContext?: string,
): { msg: string; attrs: Record<string, unknown> } {
  const attrs: Record<string, unknown> = {};
  const params = [...optionalParams];

  let context = defaultContext;
  if (params.length > 0 && typeof params[params.length - 1] === 'string') {
    const candidate = params[params.length - 1] as string;
    if (!isStackTraceString(candidate)) {
      context = candidate;
      params.pop();
    }
  }

  if (context) {
    attrs.context = context;
  }

  if (message instanceof Error) {
    attrs.error = message;
  }

  if (isError && params.length > 0) {
    const first = params[0];
    if (first instanceof Error) {
      attrs.error = first;
      params.shift();
    } else if (typeof first === 'string' && first.length > 0) {
      attrs.stack = first;
      params.shift();
    }
  }

  if (params.length === 1 && params[0] && typeof params[0] === 'object' && !Array.isArray(params[0])) {
    safeCopyObjectFields(attrs, params[0] as Record<string, unknown>);
  } else if (params.length > 0) {
    attrs.args = params;
  }

  return {
    msg: formatMessage(message),
    attrs,
  };
}

/**
 * Adapts a `SignetLogger` to NestJS's `LoggerService` interface.
 *
 * Usage in `main.ts`:
 * ```ts
 * app.useLogger(createNestLogger(obs.withLogging(createJSONSink())));
 * ```
 * Every Nest `new Logger('MyService')` and framework lifecycle log automatically
 * receives `service.*` identity, active `trace.id` / `span.id`, and OTLP export.
 */
export function createNestLogger(
  logger: SignetLogger,
  options: NestLoggerOptions = {},
): NestLoggerService {
  const { defaultContext } = options;

  return {
    log(message: unknown, ...optionalParams: unknown[]): void {
      const { msg, attrs } = parseNestParams(message, optionalParams, false, defaultContext);
      logger.info(msg, attrs);
    },

    error(message: unknown, ...optionalParams: unknown[]): void {
      const { msg, attrs } = parseNestParams(message, optionalParams, true, defaultContext);
      logger.error(msg, attrs);
    },

    warn(message: unknown, ...optionalParams: unknown[]): void {
      const { msg, attrs } = parseNestParams(message, optionalParams, false, defaultContext);
      logger.warn(msg, attrs);
    },

    debug(message: unknown, ...optionalParams: unknown[]): void {
      const { msg, attrs } = parseNestParams(message, optionalParams, false, defaultContext);
      logger.debug(msg, attrs);
    },

    verbose(message: unknown, ...optionalParams: unknown[]): void {
      const { msg, attrs } = parseNestParams(message, optionalParams, false, defaultContext);
      logger.debug(msg, { ...attrs, nest_level: 'verbose' });
    },

    fatal(message: unknown, ...optionalParams: unknown[]): void {
      const { msg, attrs } = parseNestParams(message, optionalParams, true, defaultContext);
      logger.error(msg, { ...attrs, nest_level: 'fatal' });
    },
  };
}
