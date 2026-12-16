import { describe, it, expect, vi } from 'vitest';
import {
  buildSectionedCommand,
  parseSectionOutput,
  runSectionedCommand,
  SECTION_MARKERS,
  errorRecoveryForCode,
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
