import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
 * Self-healing log transport tests.
 *
 * Regression guard for the "deleted log file never comes back" bug: pino's
 * built-in `pino/file` transport holds one fd forever, so deleting the log
 * file at runtime keeps writes going into the unlinked inode and the file is
 * never recreated until restart. The `file-self-heal.js` transport must
 * recreate the file on the next write.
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
    resetLogger();
    rmSync(logDir, { recursive: true, force: true });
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
    const { readFileSync } = await import('node:fs');
    await waitFor(
      () => existsSync(logFile) && readFileSync(logFile, 'utf8').includes('line after delete'),
    );
  });
});
