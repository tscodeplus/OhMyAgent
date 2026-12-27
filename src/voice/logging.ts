import type { VoiceLogger } from './types.js';

/**
 * Levels supported by the app logger (`logging.level` in config.yaml).
 * Voice call sites use these methods directly so the configured level filters
 * them like every other gateway log.
 */
export const VOICE_LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

type VoiceLogLevel = (typeof VOICE_LOG_LEVELS)[number];
type PinoLikeMethod = (meta: unknown, message?: string, ...args: unknown[]) => void;
type PinoLikeLogger = Record<VoiceLogLevel, PinoLikeMethod> & {
  level: string;
  child: (...args: unknown[]) => unknown;
};

const adapted = new WeakSet<object>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Error) &&
    !Buffer.isBuffer(value)
  );
}

function isPinoLikeLogger(logger: VoiceLogger): logger is VoiceLogger & PinoLikeLogger {
  return (
    typeof logger === 'object' &&
    logger !== null &&
    typeof (logger as { level?: unknown }).level === 'string' &&
    typeof (logger as { child?: unknown }).child === 'function'
  );
}

/**
 * Voice modules historically called loggers message-first
 * (`logger.warn('message', { ... })`), which pino treats as interpolation
 * arguments and drops. This adapter keeps that call style internal while
 * forwarding to a pino/Fastify logger with the structured `(meta, message)`
 * signature, preserving all configured log levels and fields.
 *
 * Plain test/custom loggers are returned unchanged so existing message-first
 * mocks keep working. Wrapping is idempotent.
 */
export function adaptVoiceLogger(logger?: VoiceLogger): VoiceLogger | undefined {
  if (!logger) return undefined;
  if (adapted.has(logger as object)) return logger;
  if (!isPinoLikeLogger(logger)) return logger;

  const wrapped: VoiceLogger = {};
  for (const level of VOICE_LOG_LEVELS) {
    const method = logger[level];
    if (typeof method !== 'function') continue;
    wrapped[level] = (message: string, ...args: unknown[]) => {
      const meta = normalizeLogMeta(args);
      if (meta === undefined) {
        (method as (msg: string) => void).call(logger, message);
        return;
      }
      (method as PinoLikeMethod).call(logger, meta, message);
    };
  }
  adapted.add(wrapped as object);
  return wrapped;
}

function normalizeLogMeta(args: unknown[]): Record<string, unknown> | undefined {
  if (args.length === 0) return undefined;
  const [first, ...rest] = args;
  let meta: Record<string, unknown>;
  if (first instanceof Error) {
    meta = { err: first };
  } else if (isPlainRecord(first)) {
    meta = { ...first };
  } else if (args.length === 1) {
    meta = { value: first };
  } else {
    meta = { args };
  }
  if (rest.length > 0) {
    if (rest.length === 1 && rest[0] instanceof Error) {
      meta.err = rest[0];
    } else if (rest.length === 1 && isPlainRecord(rest[0])) {
      Object.assign(meta, rest[0]);
    } else if (Array.isArray(meta.args)) {
      meta.args = [...(meta.args as unknown[]), ...rest];
    } else {
      meta.args = rest;
    }
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}
