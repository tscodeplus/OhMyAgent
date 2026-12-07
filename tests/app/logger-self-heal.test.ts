import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pino from 'pino';
import { createLogger, resetLogger } from '../../src/app/logger';

/**
 * Wait for an async transport to catch up.
 *
 * Fixed sleeps were the flake: the pino worker thread flushes on its own
 * schedule, so a loaded machine can take longer than any constant that is still
 * fast on an idle one. Poll with a deadline instead, and fail with the real
 * elapsed time.
 */
async function waitFor(check: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

/**
 * Wait for the transport worker to write every queued line.
 *
 * Teardown deletes the log directory; without this the worker is still holding
 * queued chunks when it goes, so deleting the directory races its writes and
 * the stream surfaces an ENOENT the suite reports as an uncaught exception.
 */
async function flushLogger(logger: pino.Logger): Promise<void> {
  await new Promise<void>((resolve) => logger.flush(() => resolve()));
}

/**
 * Read the log without racing the transport.
 *
 * The file legitimately disappears mid-rotation, so `existsSync` followed by
 * `readFileSync` can still throw ENOENT; an empty string keeps polls cheap.
 */
function readLog(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Self-healing log transport tests.
 *
 * Regression guard for the "deleted log file never comes back" bug: pino's
 * built-in `pino/file` transport holds one fd forever, so deleting the log
 * file at runtime keeps writes going into the unlinked inode and the file is
 * never recreated until restart. The `file-self-heal.js` transport must
 * recreate the file on the next write.
 *
 * The rotation cases guard the second half of the same gap: the file used to
 * grow without bound (60+ MB on a long-lived Termux install), so the transport
 * must rotate at `OHMYAGENT_LOG_MAX_BYTES` into `.<n>` generations and keep at
 * most `OHMYAGENT_LOG_KEEP` of them.
 */
describe('file-self-heal transport', () => {
  let logDir: string;
  let logFile: string;

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'oma-self-heal-'));
    logFile = join(logDir, 'ohmyagent.log');
    process.env.OHMYAGENT_LOG_DIR = logDir;
    resetLogger();
  });

  afterEach(() => {
    delete process.env.OHMYAGENT_LOG_DIR;
    delete process.env.OHMYAGENT_LOG_MAX_BYTES;
    delete process.env.OHMYAGENT_LOG_KEEP;
    resetLogger();
    // The transport worker may still be flushing its last chunks, and on
    // Windows a write landing mid-delete fails the whole removal with
    // ENOTEMPTY. Retry on a short backoff rather than racing it.
    try {
      rmSync(logDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Temp directory — leaking one must not fail the suite.
    }
  });

  it('creates the log file on first write', async () => {
    createLogger().info('first line');
    await waitFor(() => existsSync(logFile));
  });

  it('recreates the log file after it is deleted externally', async () => {
    const logger = createLogger();

    logger.info('line one');
    await waitFor(() => existsSync(logFile));

    // Simulate the user deleting the log file while the server is running.
    rmSync(logFile, { force: true });
    expect(existsSync(logFile)).toBe(false);

    // The next write must recreate the file (no restart needed).
    logger.info('line after delete');
    await waitFor(() => readLog(logFile).includes('line after delete'));
  });

  it('rotates to .1 once the file crosses OHMYAGENT_LOG_MAX_BYTES', async () => {
    process.env.OHMYAGENT_LOG_MAX_BYTES = '400';
    const logger = createLogger();

    for (let i = 0; i < 50; i++) logger.info({ i }, 'rotation line');
    await waitFor(() => existsSync(`${logFile}.1`));
    await flushLogger(logger);
  });

  it('rotates a file that is already over the cap on the first write', async () => {
    // The upgrade path: an install coming from a build without rotation has a
    // log far past the limit, and must not wait for another generation.
    process.env.OHMYAGENT_LOG_MAX_BYTES = '400';
    writeFileSync(logFile, 'x'.repeat(5_000));

    createLogger().info('first line after upgrade');
    await waitFor(() => existsSync(`${logFile}.1`));
    await flushLogger(createLogger());
  });

  it('keeps at most OHMYAGENT_LOG_KEEP generations', async () => {
    process.env.OHMYAGENT_LOG_MAX_BYTES = '400';
    process.env.OHMYAGENT_LOG_KEEP = '2';
    const logger = createLogger();

    for (let i = 0; i < 400; i++) logger.info({ i }, 'rotation line');
    await waitFor(() => existsSync(`${logFile}.1`) && existsSync(`${logFile}.2`));
    expect(existsSync(`${logFile}.3`)).toBe(false);
    await flushLogger(logger);
  });

  it('keeps appending when the rotation target cannot be replaced', async () => {
    // A non-empty directory squatting on `<file>.1` makes the rename fail on
    // every platform (EISDIR on Linux, ACCESS_DENIED on Windows — an *empty*
    // directory can be replaced there, a non-empty one cannot). `keep=1` so no
    // generation shift runs first: `rename` moves a *directory* happily, and a
    // `<file>.1` directory would simply be shifted to `<file>.2` instead of
    // blocking the rotation. The sink must degrade to over-limit growth rather
    // than losing lines.
    process.env.OHMYAGENT_LOG_MAX_BYTES = '400';
    process.env.OHMYAGENT_LOG_KEEP = '1';
    mkdirSync(`${logFile}.1`);
    writeFileSync(join(`${logFile}.1`, 'occupied'), 'x');
    const logger = createLogger();

    for (let i = 0; i < 60; i++) logger.info({ i }, 'blocked rotation line');
    // Growth past the cap proves the sink degraded instead of dropping lines.
    await waitFor(() => readLog(logFile).length > 400);
    expect(readLog(logFile)).toContain('blocked rotation line');
    expect(statSync(`${logFile}.1`).isDirectory()).toBe(true);
    await flushLogger(logger);
  });
});
