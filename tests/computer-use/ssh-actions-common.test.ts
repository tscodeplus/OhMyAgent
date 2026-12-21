import { describe, it, expect, vi } from 'vitest';
import {
  buildSectionedCommand,
  parseSectionOutput,
  runSectionedCommand,
  SECTION_MARKERS,
  errorRecoveryForCode,
  waitForUserIdle,
  InjectionClock,
} from '../../src/computer-use/ssh-actions-common.js';
import type { ExecRunner } from '../../src/computer-use/ssh-actions-common.js';

/** One section of a batched shell command's stdout (marker format). */
function section(id: string, stdout: string, exitCode = 0): string {
  return `${SECTION_MARKERS.begin}${id}\n${stdout}\n${SECTION_MARKERS.end}${id}:${exitCode}`;
}

describe('sectioned remote commands', () => {
  it('delimits each command and records its exit status in one shell line', () => {
    const command = buildSectionedCommand([
      { id: 'probe', command: 'echo probe' },
      { id: 'act', command: 'false' },
    ]);

    expect(command).toContain(`${SECTION_MARKERS.begin}probe`);
    expect(command).toContain(`${SECTION_MARKERS.begin}act`);
    expect(command).toContain(`'${SECTION_MARKERS.end}act:'$?`);
    // Commands run in the given order.
    expect(command.indexOf('probe')).toBeLessThan(command.indexOf('act'));
  });

  it('rejects section ids that could break the marker protocol', () => {
    expect(() => buildSectionedCommand([{ id: 'a; rm -rf /', command: 'true' }])).toThrow(
      'Invalid section id',
    );
  });

  it('parses multiline output and non-zero exit codes per section', () => {
    const stdout = [
      section('tree', 'line1\nline2', 0),
      section('action', 'boom', 3),
      'noise outside any section',
    ].join('\n');

    const sections = parseSectionOutput(stdout);

    expect(sections.get('tree')).toEqual({ stdout: 'line1\nline2', exitCode: 0 });
    expect(sections.get('action')).toEqual({ stdout: 'boom', exitCode: 3 });
  });

  it('runs every section through exactly one runner invocation', async () => {
    const execFn = vi.fn().mockResolvedValue({
      stdout: [section('a', 'one'), section('b', 'two')].join('\n'),
      stderr: '',
      exitCode: 0,
    });
    const runner: ExecRunner = { exec: execFn };

    const sections = await runSectionedCommand(runner, [
      { id: 'a', command: 'echo one' },
      { id: 'b', command: 'echo two' },
    ]);

    expect(execFn).toHaveBeenCalledTimes(1);
    expect(sections.get('a')?.stdout).toBe('one');
    expect(sections.get('b')?.stdout).toBe('two');
  });
});

describe('error recovery hints', () => {
  it('marks a blocked Windows foreground activation as retryable with an actionable hint', () => {
    const meta = errorRecoveryForCode('FOCUS_BLOCKED');
    expect(meta.retryable).toBe(true);
    expect(meta.suggestion).toContain('foreground lock');
    expect(meta.suggestion).toContain('coordinate click');
  });

  it('keeps an unknown code hint-free', () => {
    expect(errorRecoveryForCode('SOMETHING_ELSE')).toEqual({});
  });
});

describe('waitForUserIdle (shared user-activity guard)', () => {
  it('refuses when the user stays active through the bounded wait', async () => {
    const sample = vi.fn().mockResolvedValue(1000);
    const result = await waitForUserIdle(sample, { userActiveWaitMs: 20, pollMs: 5 });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('actively using');
    // It polled instead of refusing on the first sample.
    expect(sample.mock.calls.length).toBeGreaterThan(1);
  });

  it('waits for the user to go idle and then allows the input', async () => {
    let idleMs = 500;
    const sample = vi.fn().mockImplementation(async () => {
      idleMs = 5000;
      return idleMs;
    });
    const result = await waitForUserIdle(sample, { userActiveWaitMs: 500, pollMs: 5 });
    expect(result).toEqual({ ok: true });
    expect(sample).toHaveBeenCalledTimes(1);
  });

  it('force bypasses the gate without sampling', async () => {
    const sample = vi.fn().mockResolvedValue(0);
    const result = await waitForUserIdle(sample, { force: true });
    expect(result).toEqual({ ok: true });
    expect(sample).not.toHaveBeenCalled();
  });

  it('userActiveMs 0 disables the gate without sampling', async () => {
    const sample = vi.fn().mockResolvedValue(0);
    const result = await waitForUserIdle(sample, { userActiveMs: 0 });
    expect(result).toEqual({ ok: true });
    expect(sample).not.toHaveBeenCalled();
  });

  it('an unknown idle time never blocks (a failed probe is not evidence)', async () => {
    const result = await waitForUserIdle(vi.fn().mockResolvedValue(undefined));
    expect(result).toEqual({ ok: true });
  });

  it('reuses an idle sample the caller already read', async () => {
    const sample = vi.fn();
    const result = await waitForUserIdle(sample, {}, { idleMs: 60_000 });
    expect(result).toEqual({ ok: true });
    expect(sample).not.toHaveBeenCalled();
  });
});

describe('InjectionClock (self-injection exclusion)', () => {
  const now = 1_000_000;

  it('ignores an idle sample that matches our own injection', () => {
    const clock = new InjectionClock();
    clock.mark(now - 100);
    expect(clock.effectiveIdleMs(150, now)).toBeUndefined();
  });

  it('keeps a much fresher sample: real user input after our injection', () => {
    const clock = new InjectionClock();
    clock.mark(now - 5000);
    expect(clock.effectiveIdleMs(1000, now)).toBe(1000);
  });

  it('keeps an older sample: user input before our injection', () => {
    const clock = new InjectionClock();
    clock.mark(now - 100);
    expect(clock.effectiveIdleMs(2000, now)).toBe(2000);
  });

  it('keeps the raw sample when no injection was recorded', () => {
    expect(new InjectionClock().effectiveIdleMs(150, now)).toBe(150);
  });

  it('reset forgets the mark', () => {
    const clock = new InjectionClock();
    clock.mark(now - 100);
    clock.reset();
    expect(clock.effectiveIdleMs(150, now)).toBe(150);
  });
});

describe('waitForUserIdle with an InjectionClock', () => {
  it('does not block on the idle time refreshed by our own injection', async () => {
    const clock = new InjectionClock();
    clock.mark(Date.now() - 100);
    const result = await waitForUserIdle(vi.fn().mockResolvedValue(150), {
      userActiveWaitMs: 20,
      pollMs: 5,
      injectionClock: clock,
    });
    expect(result).toEqual({ ok: true });
  });

  it('still refuses on real user input after our injection', async () => {
    const clock = new InjectionClock();
    clock.mark(Date.now() - 5000);
    const result = await waitForUserIdle(vi.fn().mockResolvedValue(1000), {
      userActiveWaitMs: 20,
      pollMs: 5,
      injectionClock: clock,
    });
    expect(result.ok).toBe(false);
  });

  it('still refuses on user input that predates our injection', async () => {
    const clock = new InjectionClock();
    clock.mark(Date.now() - 100);
    const result = await waitForUserIdle(vi.fn().mockResolvedValue(2000), {
      userActiveWaitMs: 20,
      pollMs: 5,
      injectionClock: clock,
    });
    expect(result.ok).toBe(false);
  });
});
