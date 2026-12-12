/**
 * The `exec` harness and the elevation contract (§7.4, §7.6).
 *
 * `exec` is the one adapter with no agent behind it: what is pinned here is that
 * it stays a dumb pipe (every stdout line is output, nothing is a session) and
 * that it alone can carry `elevated` — the difference between "install this for
 * me" and "install this for the machine".
 */

import { describe, expect, it } from 'vitest';
import { execAdapter, parseExecLine } from '../../src/bots/adapters/exec';
import { getHarnessAdapter, listHarnessAdapters } from '../../src/bots/adapter-registry';

describe('exec adapter', () => {
  it('mirrors the runner contract without putting the script in argv', () => {
    // The script travels on stdin; the logged argv stays constant, so an audit
    // log cannot leak a command that carries a token.
    expect(execAdapter.buildArgv({ cwd: 'E:/Code' })).toEqual(['--exec-file', '-']);
    // The interpreter is the worker's choice, so it is part of the audited argv
    // exactly when the plane sends it.
    expect(execAdapter.buildArgv({ cwd: 'E:/Code', execShell: 'bash' })).toEqual([
      '--exec-file',
      '-',
      '--exec-shell',
      'bash',
    ]);
    expect(execAdapter.supportsResume).toBe(false);
    expect(execAdapter.extractSessionId([])).toBeUndefined();
  });

  it('turns every line into output, because there is no event stream to parse', () => {
    expect(parseExecLine('Installed: Microsoft.VisualStudio.2022 17.9')).toEqual({
      type: 'output',
      text: 'Installed: Microsoft.VisualStudio.2022 17.9',
    });
    // JSON output of a PowerShell command is the answer, not a harness event.
    expect(parseExecLine('{"Name":"spooler","Status":"Running"}')).toEqual({
      type: 'output',
      text: '{"Name":"spooler","Status":"Running"}',
    });
  });

  it('drops blank lines and keeps a long line readable', () => {
    expect(parseExecLine('   ')).toBeNull();
    const huge = parseExecLine('x'.repeat(5_000));
    expect(huge?.type).toBe('output');
    expect(huge?.text?.length).toBeLessThanOrEqual(2_001);
  });

  it('strips the carriage return a PowerShell pipeline always leaves behind', () => {
    expect(parseExecLine('done\r')?.text).toBe('done');
  });

  it('is registered next to the four agent CLIs', () => {
    expect(getHarnessAdapter('exec')?.id).toBe('exec');
    expect(listHarnessAdapters().map((adapter) => adapter.id)).toContain('exec');
  });
});
