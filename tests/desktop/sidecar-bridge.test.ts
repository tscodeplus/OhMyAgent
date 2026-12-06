/**
 * Desktop sidecar — the remote half of the shell bridge.
 *
 * The gateway forwards the *resolved* timeout as `timeout_ms`; this tree cannot
 * import the gateway's clamp (it builds from its own rootDir), so these two
 * functions are the contract between them. They used to read `timeoutMs`, a key
 * nobody ever sent, which meant every desktop command silently ran with the 60s
 * default regardless of what the model asked for.
 *
 * `runShell` also replaced `execSync`, which blocked the whole sidecar (the
 * ping timer starved, `/stop` was impossible) and could not report how the
 * process ended.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runShell,
  resolveShellTimeoutMs,
  NO_OUTPUT,
  readFilePage,
} from '../../desktop/sidecar/src/bridge.js';

describe('resolveShellTimeoutMs', () => {
  it('honours the key the gateway actually sends', () => {
    expect(resolveShellTimeoutMs({ timeout_ms: 300_000 })).toBe(300_000);
    expect(resolveShellTimeoutMs({ timeout_ms: 1_500 })).toBe(1_500);
  });

  it('falls back to the 60s default when nothing usable is sent', () => {
    expect(resolveShellTimeoutMs({})).toBe(60_000);
    expect(resolveShellTimeoutMs({ timeout_ms: 'abc' })).toBe(60_000);
    expect(resolveShellTimeoutMs({ timeout_ms: 0 })).toBe(60_000);
    expect(resolveShellTimeoutMs({ timeout_ms: -5 })).toBe(60_000);
    expect(resolveShellTimeoutMs({ timeout_ms: Number.NaN })).toBe(60_000);
  });

  it('still accepts the legacy camelCase key', () => {
    expect(resolveShellTimeoutMs({ timeoutMs: 9_000 })).toBe(9_000);
  });
});

describe('runShell', () => {
  it('returns the output and the exit code of a successful command', async () => {
    const result = await runShell({ command: 'echo hi' });
    expect(result.content).toContain('hi');
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBe(false);
    expect(result.truncated).toBe(false);
  });

  it('reports a non-zero exit instead of throwing', async () => {
    const result = await runShell({ command: 'node -e "process.exit(3)"' });
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
    // No output at all still has to say something readable.
    expect(result.content).toBe(NO_OUTPUT);
  });

  it('kills a command at the per-call timeout instead of its own 60s default', async () => {
    const started = Date.now();
    // 10s of sleep, 300ms budget: honouring `timeout_ms` is the only way this
    // returns before the 10s vitest timeout.
    const result = await runShell({
      command: 'node -e "setTimeout(() => {}, 10000)"',
      timeout_ms: 300,
    });

    expect(result.timedOut).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('can be cancelled, and says so rather than blaming the clock', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const promise = runShell(
      { command: 'node -e "setTimeout(() => {}, 10000)"', timeout_ms: 30_000 },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 100);

    const result = await promise;
    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
    // SIGTERM reaches the shell immediately; the 5s SIGKILL grace is a fallback.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('does not spawn at all when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runShell(
      { command: 'node -e "setTimeout(() => {}, 10000)"', timeout_ms: 30_000 },
      { signal: controller.signal },
    );
    expect(result.cancelled).toBe(true);
  });

  it('spills output past the capture cap to a file the model can page', async () => {
    // 11MB > the 10MB in-memory cap, so the full text goes to a temp file and
    // only a preview rides back over the socket.
    const result = await runShell({
      command: `node -e "process.stdout.write('x'.repeat(11 * 1024 * 1024))"`,
    });

    expect(result.truncated).toBe(true);
    expect(result.spillPath).toBeTruthy();
    expect(existsSync(result.spillPath!)).toBe(true);
    // The preview is bounded; the file holds the whole thing.
    expect(result.content.length).toBeLessThan(1_000_000);
    expect(readFileSync(result.spillPath!, 'utf-8')).toHaveLength(11 * 1024 * 1024);
    rmSync(result.spillPath!, { force: true });
  });
});

describe('readFilePage', () => {
  it('pages a spilled file by line and says where to continue', () => {
    const file = join(tmpdir(), `oma-page-${process.pid}.log`);
    writeFileSync(file, Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n'));

    try {
      const page = readFilePage(file, { offset: 3, limit: 4 });
      expect(page).toContain('line 3');
      expect(page).toContain('line 6');
      expect(page).not.toContain('line 7');
      // The model needs the next offset, otherwise paging stalls.
      expect(page).toMatch(/offset=7/);
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('explains a past-the-end offset instead of returning an empty string', () => {
    const file = join(tmpdir(), `oma-page-${process.pid}-b.log`);
    writeFileSync(file, 'only one line');
    try {
      expect(readFilePage(file, { offset: 99, limit: 5 })).toMatch(/past the end/i);
    } finally {
      rmSync(file, { force: true });
    }
  });
});
