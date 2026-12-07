import pino from 'pino';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let cachedLogger: pino.Logger | null = null;

/**
 * Resolve the log directory with this priority:
 *   1. `OHMYAGENT_LOG_DIR` env var (explicit override)
 *   2. `$OHMYAGENT_HOME/logs` (when OHMYAGENT_HOME is set)
 *   3. `~/.ohmyagent/logs` (default)
 */
function resolveLogDir(): string {
  if (process.env.OHMYAGENT_LOG_DIR) return process.env.OHMYAGENT_LOG_DIR;
  if (process.env.OHMYAGENT_HOME) return join(process.env.OHMYAGENT_HOME, 'logs');
  return join(homedir(), '.ohmyagent', 'logs');
}

/** Default per-file size cap; the transport rotates on the append that crosses it. */
const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Default number of rotated `ohmyagent.log.<n>` generations kept. */
const DEFAULT_LOG_KEEP = 5;

/**
 * Parse a non-negative integer knob from the environment.
 *
 * The transport runs in pino's worker thread and only sees options baked into
 * the target, so `config.yaml` cannot reach it — env is the knob. A bad value
 * must not silently pick a surprising retention policy, so it is reported on
 * stderr (the log sink is not up yet) and replaced by the default.
 */
function readLogInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) {
    process.stderr.write(
      `[logger] ${name}="${raw}" is not an integer >= ${min} — using ${fallback}\n`,
    );
    return fallback;
  }
  return Math.floor(parsed);
}

/**
 * Create a pino logger instance.
 *
 * Console output:
 *   - Development: pino-pretty formatting for human-readable output.
 *   - Production: raw JSON lines.
 *
 * Both go through the console-transport.js worker, which writes each line with
 * `process.stdout.write` instead of a raw fd. On Windows a console decodes
 * fd writes with its output code page (CP936 on a Chinese system), which turns
 * UTF-8 log lines into mojibake; the stream API uses the code-page-independent
 * `WriteConsoleW` path. See that file's header for the measurements.
 *
 * File output:
 *   - Always writes to <logDir>/ohmyagent.log (appended, never truncated).
 *   - Log directory defaults to ~/.ohmyagent/logs; override with
 *     OHMYAGENT_LOG_DIR or OHMYAGENT_HOME.
 *   - The file target is a self-healing transport (src/app/file-self-heal.js):
 *     it rotates at OHMYAGENT_LOG_MAX_BYTES (default 10 MB) keeping
 *     OHMYAGENT_LOG_KEEP generations (default 5), and recreates the file if it
 *     is deleted while the server runs.
 *
 * Result is cached — subsequent calls return the same instance.
 */
export function createLogger(level?: string): pino.Logger {
  if (cachedLogger) return cachedLogger;

  const isDev = process.env.NODE_ENV !== 'production';
  const logLevel = level ?? 'info';
  const logDir = resolveLogDir();

  // Build transport targets
  const targets: pino.TransportTargetOptions[] = [];

  if (isDev) {
    targets.push({
      target: './console-transport.js',
      options: {
        pretty: {
          colorize: true,
          translateTime: 'SYS:HH:MM:ss',
          ignore: 'pid,hostname',
        },
      },
      // `trace`, not the requested level: transport targets filter BEFORE the
      // root logger and bake this value at construction, so a target built at
      // 'info' swallowed every later debug line — `logger.level = 'debug'` (the
      // hot-reload path, and the cold-start assignment in bootstrap) filtered at
      // the root and then died here. The root level is the single filter.
      level: 'trace',
    });
  } else {
    // Production: raw JSON lines to stdout
    targets.push({
      target: './console-transport.js',
      options: {},
      level: 'trace',
    });
  }

  // File transport: always write logs to disk.
  // Uses the self-healing `file-self-heal.js` worker instead of pino's
  // built-in `pino/file`, so the log file is recreated automatically if it is
  // deleted while the process is running (pino/file holds one fd forever and
  // would keep writing into the unlinked inode, never recreating the file),
  // and so the file is rotated instead of growing without bound.
  try {
    mkdirSync(logDir, { recursive: true });
  } catch {
    // Directory might already exist or be unwritable — don't crash
  }
  targets.push({
    target: './file-self-heal.js',
    options: {
      destination: join(logDir, 'ohmyagent.log'),
      mkdir: true,
      maxBytes: readLogInt('OHMYAGENT_LOG_MAX_BYTES', DEFAULT_LOG_MAX_BYTES, 0),
      keep: readLogInt('OHMYAGENT_LOG_KEEP', DEFAULT_LOG_KEEP, 1),
    },
    level: 'trace',
  });

  cachedLogger = pino({
    level: logLevel,
    transport: { targets },
  });

  return cachedLogger;
}

/**
 * Patch a pino logger in-place so calls never throw when the worker thread
 * has exited (common during Electron app shutdown on Windows).
 *
 * All log methods (trace/debug/info/warn/error/fatal) are replaced with
 * versions that silently swallow "worker has exited" errors. Other errors
 * still propagate. Safe to call multiple times on the same logger.
 *
 * Returns the same logger instance for chaining convenience.
 */
export function safeLogWrapper(logger: pino.Logger): pino.Logger {
  const levels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];

  for (const level of levels) {
    const original = (logger as any)[level];
    if (typeof original === 'function' && !(original as any).__safeWrapped) {
      (logger as any)[level] = (...args: any[]) => {
        try {
          return original.apply(logger, args);
        } catch (err: any) {
          if (err?.message?.includes('worker has exited')) {
            // pino transport worker already dead — not actionable during shutdown
            return;
          }
          throw err;
        }
      };
      (logger as any)[level].__safeWrapped = true;
    }
  }

  return logger;
}

/**
 * Reset cached logger (for testing).
 */
export function resetLogger(): void {
  cachedLogger = null;
}
