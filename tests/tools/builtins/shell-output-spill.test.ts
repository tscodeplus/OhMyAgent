/**
 * Shell output shaping + spill.
 *
 * Three contracts are pinned here, each one a bug that used to be invisible:
 *   - a long output keeps its TAIL (the verdict of a build log), not only its head;
 *   - the full text reaches disk and the model is told the absolute path;
 *   - a per-call `timeout_ms` is clamped instead of trusted.
 */

import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createShellToolDefinition,
  shellOffloadFromConfig,
} from '../../../src/tools/builtins/shell/definition.js';
import { createShellTool } from '../../../src/tools/builtins/shell-tool.js';
import {
  clampCallTimeoutMs,
  DEFAULT_MAX_CALL_TIMEOUT_MS,
  MIN_CALL_TIMEOUT_MS,
  resolveCallTimeout,
} from '../../../src/tools/builtins/shell/timeout.js';

function makeCtx(overrides: Record<string, unknown> = {}) {
  return { cwd: process.cwd(), services: {}, policyScope: {} as any, ...overrides } as any;
}

function resultText(result: { content: unknown[] }): string {
  return (result.content as any[]).map((b: any) => b.text ?? '').join('');
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'oma-shell-spill-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A command whose output is long enough to be truncated at both ends. */
const LONG_OUTPUT = "node -e \"process.stdout.write('a'.repeat(196) + 'TAIL-MARKER')\"";

describe('shell output truncation', () => {
  it('keeps head and tail, dropping only the middle', async () => {
    // 200 rather than 50: the omission notice is itself ~47 characters in en,
    // and it now counts inside the budget. At a 50-character cap the notice
    // alone exhausts it (covered by the pathological-cap case below), which
    // says nothing about head/tail behaviour.
    const def = createShellToolDefinition({ maxOutputLength: 200 });
    const result = await def.execute({ command: LONG_OUTPUT }, makeCtx());

    const text = resultText(result);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).toContain('omitted');
    // The tail is what a head-only truncation used to throw away.
    expect(text).toContain('TAIL-MARKER');
  });

  it('does not spill when the output fits', async () => {
    const baseDir = await makeTempDir();
    const def = createShellToolDefinition({
      maxOutputLength: 12_000,
      offload: { enabled: true, baseDir },
    });
    const result = await def.execute({ command: 'echo small' }, makeCtx({ sessionId: 's1' }));

    expect(resultText(result)).toContain('small');
    expect((result.metadata ?? {}).fullOutputPath).toBeUndefined();
    expect(existsSync(join(baseDir, 'offload'))).toBe(false);
  });
});

describe('shell output spill', () => {
  it('writes the full output to disk and hands the model an absolute path', async () => {
    const baseDir = await makeTempDir();
    const def = createShellToolDefinition({
      maxOutputLength: 50,
      offload: { enabled: true, baseDir },
    });
    const result = await def.execute({ command: LONG_OUTPUT }, makeCtx({ sessionId: 'sess-1' }));

    const text = resultText(result);
    const absPath = (result.metadata ?? {}).fullOutputPath as string;
    expect(absPath).toBeTruthy();
    expect(text).toContain(absPath);
    // The path must be usable by file_read: absolute, under the offload root.
    expect(absPath.startsWith(baseDir)).toBe(true);
    expect(existsSync(absPath)).toBe(true);

    // The spilled payload is the PRE-truncation text — the whole point is that
    // the model can page back in what the context could not hold.
    const spilled = await readFile(absPath, 'utf-8');
    expect(spilled).toHaveLength(207);
    expect(spilled).toContain('TAIL-MARKER');
  });

  it('never leaks the full text into metadata', async () => {
    const baseDir = await makeTempDir();
    const def = createShellToolDefinition({
      maxOutputLength: 50,
      offload: { enabled: true, baseDir },
    });
    const result = await def.execute({ command: LONG_OUTPUT }, makeCtx({ sessionId: 'sess-2' }));
    // metadata is persisted and replayed on cold reload — a 200-char payload is
    // tolerable, but the contract is that only the path survives.
    expect(Object.keys(result.metadata ?? {})).not.toContain('fullOutput');
    expect(JSON.stringify(result.metadata)).not.toContain('TAIL-MARKER');
  });

  it('keeps head + tail when spilling is disabled or the session is unknown', async () => {
    const def = createShellToolDefinition({ maxOutputLength: 200 });
    const result = await def.execute({ command: LONG_OUTPUT }, makeCtx());
    expect(resultText(result)).toContain('TAIL-MARKER');
    expect(result.metadata?.fullOutputPath).toBeUndefined();
  });
});

describe('per-call timeout', () => {
  it('clamps into [MIN, ceiling]', () => {
    expect(clampCallTimeoutMs(5_000)).toBe(5_000);
    expect(clampCallTimeoutMs(1)).toBe(MIN_CALL_TIMEOUT_MS);
    expect(clampCallTimeoutMs(1e12)).toBe(DEFAULT_MAX_CALL_TIMEOUT_MS);
    expect(clampCallTimeoutMs(120_000, 90_000)).toBe(90_000);
    expect(clampCallTimeoutMs(undefined)).toBeUndefined();
    expect(clampCallTimeoutMs('5000' as unknown as number)).toBeUndefined();
    expect(clampCallTimeoutMs(Number.NaN)).toBeUndefined();
  });

  it('reports what the call asked for when it had to be overridden', () => {
    // Asking for the exact value must not look like a clamp — the notice only
    // appears when the model's number was actually changed.
    expect(resolveCallTimeout(120_000, 60_000, 600_000)).toEqual({
      ms: 120_000,
      requestedMs: 120_000,
      clamped: false,
    });
    // 15 minutes against the 10-minute ceiling: the model must be able to see
    // that it asked for 900s and got 600s.
    expect(resolveCallTimeout(900_000, 60_000, 600_000)).toEqual({
      ms: 600_000,
      requestedMs: 900_000,
      clamped: true,
    });
    // No request → configured default, and nothing to report.
    expect(resolveCallTimeout(undefined, 60_000, 600_000)).toEqual({
      ms: 60_000,
      clamped: false,
    });
  });

  it('names the limit it applied, and the request it overrode', async () => {
    // 1.5s ceiling via options (the ceiling itself is not configurable in
    // production yet), 60s requested: the clamp flag must reach the model.
    const def = createShellToolDefinition({
      timeoutMs: 400,
      maxCallTimeoutMs: 1_500,
      killGraceMs: 50,
    });
    const result = await def.execute(
      { command: 'node -e "setTimeout(() => {}, 10000)"', timeout_ms: 60_000 },
      makeCtx(),
    );

    const text = resultText(result);
    expect(result.isError).toBe(true);
    // The applied limit, not the requested one — and not rounded up to "2s".
    expect(text).toMatch(/1\.5s/);
    // And an explicit statement that the request was overridden.
    expect(text).toMatch(/60s/);
  });

  it('does not blame a timeout when the call was cancelled', async () => {
    const def = createShellToolDefinition({ timeoutMs: 10_000 });
    const controller = new AbortController();
    const promise = def.execute(
      { command: 'node -e "setTimeout(() => {}, 10000)"' },
      makeCtx({ signal: controller.signal }),
    );
    setTimeout(() => controller.abort(), 100);

    const result = await promise;
    const text = resultText(result);
    expect(result.isError).toBe(true);
    // `/stop` is not a timeout: no duration may be claimed for it.
    expect(text).not.toMatch(/timed out|超时/i);
    expect(text).toMatch(/cancel|取消/i);
  });

  it('honours a longer per-call timeout than the default', async () => {
    const def = createShellToolDefinition({ timeoutMs: 200 });
    const start = Date.now();
    const result = await def.execute(
      // Sleeps past the 200ms default but well inside the requested 3s.
      { command: 'node -e "setTimeout(() => {}, 1200)"', timeout_ms: 3_000 },
      makeCtx(),
    );
    expect(Date.now() - start).toBeGreaterThan(900);
    expect(resultText(result)).not.toMatch(/超时|timed out/i);
  });

  it('never kills a healthy command at the SIGKILL grace period', async () => {
    // Regression: the SIGKILL escalation timer was armed at spawn, so every
    // command outliving the 5s grace died with a non-zero exit and no
    // diagnostic — a long build, an install, a test run. The grace may only
    // follow a SIGTERM that the call timeout (or an abort) actually sent.
    const legacy = createShellTool({ timeoutMs: 5_000, killGraceMs: 150 });
    const started = Date.now();
    const result = (await legacy.execute('t', {
      command: 'node -e "setTimeout(() => {}, 700)"',
    })) as {
      isError?: boolean;
      content: unknown;
    };
    expect(Date.now() - started).toBeGreaterThanOrEqual(600);
    expect(result.isError).toBeFalsy();
  });

  it('still escalates when the timeout fires', async () => {
    const legacy = createShellTool({ timeoutMs: 200, killGraceMs: 100 });
    const started = Date.now();
    const result = (await legacy.execute('t', {
      command: 'node -e "setTimeout(() => {}, 5000)"',
    })) as {
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    // SIGTERM at 200ms ends it; the escalation is a fallback, not the deadline.
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it('declares the requested timeout to the turn watchdog', () => {
    const def = createShellToolDefinition({ timeoutMs: 60_000 });
    const budget = def.runtimeBudgetMs as (args: unknown) => number;
    expect(budget({ timeout_ms: 300_000 })).toBe(305_000);
    // Clamped before it reaches the watchdog.
    expect(budget({ timeout_ms: 10_000_000 })).toBe(DEFAULT_MAX_CALL_TIMEOUT_MS + 5_000);
    // No per-call value → the configured default plus settle grace.
    expect(budget({})).toBe(65_000);
  });
});

describe('shellOffloadFromConfig', () => {
  it('is undefined when offloading is disabled', () => {
    expect(shellOffloadFromConfig({ enabled: false, refDir: '' }, '/data/app.db')).toBeUndefined();
    expect(shellOffloadFromConfig(undefined, '/data/app.db')).toBeUndefined();
  });

  it('falls back to the database directory, mirroring agent-factory', async () => {
    const baseDir = await makeTempDir();
    const databasePath = join(baseDir, 'data', 'app.db');
    const resolved = shellOffloadFromConfig({ enabled: true, refDir: '' }, databasePath);
    expect(resolved?.baseDir).toBe(resolve(join(baseDir, 'data')));
  });

  it('prefers an explicit refDir', async () => {
    const baseDir = await makeTempDir();
    const refDir = join(baseDir, 'spill-root');
    const resolved = shellOffloadFromConfig(
      { enabled: true, refDir },
      join(baseDir, 'data', 'app.db'),
    );
    expect(resolved?.baseDir).toBe(resolve(refDir));
  });
});

describe('signal deaths are named', () => {
  it('names the signal instead of printing "exit code null"', async () => {
    // `code` is null when a process is signaled; "exit code null" reads like a
    // gateway bug. The branch is unit-tested rather than spawned: the shell
    // converts a grandchild's signal death into an ordinary exit code, and a
    // self-kill is not expressible portably (`$$` is literal under cmd.exe).
    const { describeExit } = await import('../../../src/tools/builtins/shell/exit-status.js');
    expect(describeExit(null, 'SIGKILL')).toMatch(/SIGKILL/);
    expect(describeExit(null, 'SIGKILL')).not.toContain('null');
    expect(describeExit(3, null)).toContain('3');
  });
});

describe('desktop bridge result shaping', () => {
  const bridged = (
    data: { content?: string } | undefined,
    onProgress?: (t: string) => void,
    maxOutputLength?: number,
  ) => {
    const callTool = vi.fn().mockResolvedValue({ ok: true, data });
    const def = createShellToolDefinition({ timeoutMs: 60_000, maxOutputLength });
    return {
      def,
      callTool,
      run: (args: Record<string, unknown> = { command: 'echo hi' }) =>
        def.execute(
          args,
          makeCtx({ desktopBridge: { callTool }, onProgress, sessionId: 'sess-1' }),
        ),
    };
  };

  it('applies the same head/tail budget to text coming back from the desktop', async () => {
    // 5000 chars through the bridge: before this the whole blob went into the
    // model context verbatim (only the remote's 10MB maxBuffer bounded it).
    // The marker sits in the tail region on purpose: the tail is what a
    // head-only budget would have thrown away.
    const raw = 'a'.repeat(4_900) + 'TAIL-MARKER' + 'b'.repeat(100);
    const { run } = bridged({ content: raw }, undefined, 500);
    const result = await run();
    const text = resultText(result);

    expect(text.length).toBeLessThan(1_000);
    expect(text).toContain('omitted');
    expect(text).toContain('TAIL-MARKER');
    expect(result.isError).toBe(false);
  });

  it('spills the remote full text so file_read can page it', async () => {
    const baseDir = await makeTempDir();
    const raw = 'x'.repeat(5_000);
    const callTool = vi.fn().mockResolvedValue({ ok: true, data: { content: raw } });
    const def = createShellToolDefinition({
      maxOutputLength: 400,
      offload: { enabled: true, baseDir },
    });

    const result = await def.execute(
      { command: 'cat big.log' },
      makeCtx({ desktopBridge: { callTool }, sessionId: 'sess-bridge' }),
    );

    const absPath = (result.metadata ?? {}).fullOutputPath as string;
    expect(absPath).toBeTruthy();
    // Readable by file_read: absolute and under the offload root.
    expect(absPath.startsWith(baseDir)).toBe(true);
    expect(existsSync(absPath)).toBe(true);
    expect(await readFile(absPath, 'utf-8')).toHaveLength(5_000);
    expect(resultText(result)).toContain(absPath);
    // The full text must never ride along in metadata.
    expect(JSON.stringify(result.metadata)).not.toContain(raw);
  });

  it('reports a remote failure with the same wording as a local one', async () => {
    const callTool = vi.fn().mockResolvedValue({ ok: false, error: 'ENOENT: no such file' });
    const def = createShellToolDefinition({ timeoutMs: 60_000 });
    const result = await def.execute(
      { command: 'cat missing' },
      makeCtx({ desktopBridge: { callTool }, sessionId: 's1' }),
    );

    const text = resultText(result);
    expect(result.isError).toBe(true);
    // Same locale key as the local failure path, not a bare English prefix.
    expect(text).toMatch(/Error: ENOENT|错误：ENOENT/);
    expect(text).not.toContain('Shell error:');
  });

  it('heartbeats while the desktop runs the command', async () => {
    const ticks: string[] = [];
    const callTool = vi.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ ok: true, data: { content: 'ok' } }), 80),
        ),
    );
    const def = createShellToolDefinition({ timeoutMs: 60_000, progressIntervalMs: 10 });

    await def.execute(
      { command: 'long-task' },
      makeCtx({
        desktopBridge: { callTool },
        sessionId: 's1',
        onProgress: (t: string) => ticks.push(t),
      }),
    );

    // The heartbeat used to start only on the local path, so a bridged command
    // showed nothing to the user for its whole duration.
    expect(ticks.length).toBeGreaterThan(0);
  });
});

describe('desktop bridge outcome mapping', () => {
  const bridged = (data: Record<string, unknown>, ok = true) => {
    const callTool = vi.fn().mockResolvedValue({ ok, data });
    const def = createShellToolDefinition({ timeoutMs: 60_000 });
    return (args: Record<string, unknown> = { command: 'x' }, signal?: AbortSignal) =>
      def.execute(args, makeCtx({ desktopBridge: { callTool }, sessionId: 's1', signal }));
  };

  it('words a remote timeout exactly like a local one', async () => {
    const run = bridged({ content: '', exitCode: 1, timedOut: true, cancelled: false });
    const text = resultText(await run({ command: 'slow', timeout_ms: 120_000 }));

    // Same key, same limit, and the clamp disclosure when the request was cut.
    expect(text).toMatch(/timed out|超时/i);
    expect(text).toMatch(/120s/);
  });

  it('words a remote cancellation as a cancellation, not a timeout', async () => {
    const run = bridged({ content: '', exitCode: null, cancelled: true, timedOut: false });
    const text = resultText(await run());
    expect(text).toMatch(/cancel|取消/i);
    expect(text).not.toMatch(/timed out|超时/i);
  });

  it('reports a remote non-zero exit through the same exit wording', async () => {
    const run = bridged({ content: 'boom', exitCode: 2, signal: null });
    const result = await run();
    const text = resultText(result);
    expect(result.isError).toBe(true);
    expect(text).toContain('boom');
    // `describeExit` says "exit code 2"; a bare "Shell error:" does not.
    expect(text).toMatch(/exit code 2/);
  });

  it('names the signal when the remote process was killed', async () => {
    const run = bridged({ content: '', exitCode: null, signal: 'SIGKILL' });
    const text = resultText(await run());
    expect(text).toMatch(/SIGKILL/);
  });

  it('turns an aborted bridge call into a cancellation', async () => {
    const controller = new AbortController();
    const callTool = vi.fn(() => {
      controller.abort();
      return Promise.reject(
        Object.assign(new Error('cancelled'), { name: 'BridgeCallCancelledError' }),
      );
    });
    const def = createShellToolDefinition({ timeoutMs: 60_000 });
    const result = await def.execute(
      { command: 'long' },
      makeCtx({ desktopBridge: { callTool }, sessionId: 's1', signal: controller.signal }),
    );
    expect(resultText(result)).toMatch(/cancel|取消/i);
  });

  it('points at the desktop spill file when the remote output overflowed', async () => {
    const run = bridged({
      content: 'preview',
      exitCode: 0,
      truncated: true,
      spillPath: 'C:/Users/x/AppData/Local/Temp/oma-shell-1.log',
    });
    const result = await run();
    expect(resultText(result)).toContain('/Temp/oma-shell-1.log');
    expect(result.metadata?.fullOutputPath).toBe('C:/Users/x/AppData/Local/Temp/oma-shell-1.log');
  });
});

describe('desktop bridge forwarding', () => {
  it('gives the bridge the timeout the call asked for, not a flat 60s', async () => {
    const callTool = vi.fn().mockResolvedValue({ ok: true, data: { content: 'done' } });
    const def = createShellToolDefinition({ timeoutMs: 60_000 });

    await def.execute(
      { command: 'echo hi', timeout_ms: 300_000 },
      makeCtx({ desktopBridge: { callTool } }),
    );

    // The gateway's patience for the remote call must cover the child's own
    // timeout: a flat 60s killed every long command on the desktop path while
    // the identical call ran for 10 minutes locally.
    expect(callTool).toHaveBeenCalledTimes(1);
    const forwardedTimeout = callTool.mock.calls[0][2] as number;
    expect(forwardedTimeout).toBeGreaterThanOrEqual(300_000);
    // Still bounded by the same ceiling as the local path.
    expect(forwardedTimeout).toBeLessThan(700_000);
  });

  it('falls back to the configured default when the call asks for nothing', async () => {
    const callTool = vi.fn().mockResolvedValue({ ok: true, data: { content: 'done' } });
    const def = createShellToolDefinition({ timeoutMs: 90_000 });
    await def.execute({ command: 'echo hi' }, makeCtx({ desktopBridge: { callTool } }));
    const forwardedTimeout = callTool.mock.calls[0][2] as number;
    expect(forwardedTimeout).toBeGreaterThanOrEqual(90_000);
    expect(forwardedTimeout).toBeLessThan(120_000);
  });
});

describe('progress while a command runs', () => {
  it('reports elapsed time so a long silent command is not a frozen turn', async () => {
    const def = createShellToolDefinition({ timeoutMs: 5_000, progressIntervalMs: 80 });
    const updates: string[] = [];
    await def.execute(
      { command: 'node -e "setTimeout(() => {}, 400)"' },
      makeCtx({ onProgress: (text: string) => updates.push(text) }),
    );
    // Without the heartbeat the channel sees nothing between start and end.
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.join('\n')).toMatch(/running|执行/);
  });

  it('stays quiet when the caller supplied no progress sink', async () => {
    const def = createShellToolDefinition({ timeoutMs: 5_000, progressIntervalMs: 50 });
    const result = await def.execute({ command: 'echo hi' }, makeCtx());
    expect(resultText(result)).toContain('hi');
  });
});

describe('a kill request always settles the call', () => {
  // POSIX-only: the guard exists for the Windows `taskkill` fallback, and the
  // way to beat a process-group SIGKILL on POSIX is to leave the group — which
  // is exactly `detached`. Windows `taskkill /T` walks by parent pid, so the
  // escape hatch this test relies on does not exist there.
  it.skipIf(process.platform === 'win32')(
    'returns after the grace period even when a pipe holder escapes the group',
    async () => {
      const legacy = createShellTool({ timeoutMs: 300, killGraceMs: 150 });
      const started = Date.now();
      const result = (await legacy.execute('t', {
        // A detached child inherits stdout and survives the group kill, so
        // 'close' never fires. Without the settle guard this hangs for 30s.
        // The detached child holds stdout but leaves the group, so 'close'
        // cannot fire until it exits (6s). The guard settles at grace + 1s, so
        // "under 4s" proves the guard ran and "6s" bounds the leftover process.
        command: `node -e "require('child_process').spawn('sleep',['6'],{detached:true,stdio:'inherit'}); setTimeout(()=>{},30000)"`,
      })) as { isError?: boolean };
      expect(result.isError).toBe(true);
      expect(Date.now() - started).toBeLessThan(4_000);
    },
    20_000,
  );
});

describe('output budget is the budget', () => {
  it('keeps head + notice + tail inside maxChars', async () => {
    const { limitOutputHeadTail } =
      await import('../../../src/tools/builtins/shell/limit-output.js');
    const text = 'H'.repeat(5_000) + 'TAIL-MARKER';
    for (const budget of [200, 1_000, 4_000]) {
      const limited = limitOutputHeadTail(text, budget);
      // The omission notice used to be added on top of the budget.
      expect(limited.text.length).toBeLessThanOrEqual(budget);
      expect(limited.text).toContain('TAIL-MARKER');
      expect(limited.omittedChars).toBeGreaterThan(0);
    }

    // The notice alone exceeds a tiny cap: still must not emit more than the cap.
    const tiny = limitOutputHeadTail('x'.repeat(10_000), 12);
    expect(tiny.text.length).toBeLessThanOrEqual(12);
    expect(tiny.truncated).toBe(true);
  });
});
