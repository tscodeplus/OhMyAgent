/**
 * Desktop sidecar — the remote half of the shell bridge.
 *
 * The gateway forwards the *resolved* timeout as `timeout_ms`; this tree cannot
 * import the gateway's clamp (it builds from its own rootDir), so these two
 * functions are the contract between them. They used to read `timeoutMs`, a key
 * nobody ever sent, which meant every desktop command silently ran with the 60s
 * default regardless of what the model asked for.
 */

import { describe, it, expect } from 'vitest';
import { executeShell, resolveShellTimeoutMs } from '../../desktop/sidecar/src/bridge.js';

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

describe('executeShell', () => {
  it('returns the output of a successful command', () => {
    expect(executeShell({ command: 'echo hi' })).toContain('hi');
  });

  it('kills a command at the per-call timeout instead of its own 60s default', () => {
    const started = Date.now();
    // 10s of sleep, 300ms budget: honouring `timeout_ms` is the only way this
    // returns before the 10s vitest timeout.
    expect(() =>
      executeShell({
        command: 'node -e "setTimeout(() => {}, 10000)"',
        timeout_ms: 300,
      }),
    ).toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
