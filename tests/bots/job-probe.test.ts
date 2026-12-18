/**
 * State-file probing: what a restart learns about a job it stopped watching
 * (§7.5).
 *
 * The parsing is deliberately separated from the plane because it is the one
 * piece that has to survive a runner older or newer than this build — a probe line
 * with extra fields, a banner line before the JSON, or no answer at all must all
 * degrade to "no better information", never to a crash or an invented verdict.
 */

import { describe, expect, it } from 'vitest';
import { parseJobProbeOutput } from '../../src/bots/job-probe';

describe('parseJobProbeOutput', () => {
  it('reads a finished job: exit code, tail and the success verdict', () => {
    const probe = parseJobProbeOutput([
      JSON.stringify({
        found: true,
        alive: false,
        pid: 4242,
        startedAt: 1_000,
        endedAt: 2_000,
        exitCode: 0,
        logBytes: 120,
        tail: 'Installed 3 of 3 packages',
      }),
    ]);
    expect(probe).toEqual({
      found: true,
      alive: false,
      pid: 4242,
      startedAt: 1_000,
      endedAt: 2_000,
      exitCode: 0,
      tail: 'Installed 3 of 3 packages',
      state: 'success',
    });
  });

  it('reads a failing job as an error with its exit code', () => {
    const probe = parseJobProbeOutput([
      '{"found":true,"alive":false,"pid":7,"startedAt":1,"endedAt":2,"exitCode":1603,"tail":"fatal error"}',
    ]);
    expect(probe?.state).toBe('error');
    expect(probe?.exitCode).toBe(1603);
  });

  it('reports a job that is still running', () => {
    const probe = parseJobProbeOutput([
      '{"found":true,"alive":true,"pid":9,"startedAt":1,"endedAt":null,"exitCode":null,"tail":"copying…"}',
    ]);
    expect(probe?.state).toBe('running');
    expect(probe?.alive).toBe(true);
  });

  it('calls a dead runner with no terminal state `lost`, not success', () => {
    // The runner was killed: nobody wrote an exit code, and nobody knows whether
    // the install finished. Inventing either verdict would be a lie the operator
    // acts on.
    const probe = parseJobProbeOutput([
      '{"found":true,"alive":false,"pid":9,"startedAt":1,"endedAt":null,"exitCode":null,"tail":""}',
    ]);
    expect(probe?.state).toBe('lost');
  });

  it('answers found:false for a job the worker never saw', () => {
    expect(parseJobProbeOutput(['{"found":false}'])).toMatchObject({ found: false, state: 'lost' });
  });

  it('skips a shell banner before the JSON line', () => {
    const probe = parseJobProbeOutput(['Microsoft Windows PowerShell', '{"found":false}']);
    expect(probe?.found).toBe(false);
  });

  it('returns undefined when nothing parseable arrived', () => {
    expect(parseJobProbeOutput([])).toBeUndefined();
    expect(parseJobProbeOutput(['ssh: connect to host: refused'])).toBeUndefined();
    // A JSON line without `found` is some other tool's output, not a probe.
    expect(parseJobProbeOutput(['{"other":true}'])).toBeUndefined();
  });

  it('ignores fields a newer runner added and tolerates a missing tail', () => {
    const probe = parseJobProbeOutput([
      '{"found":true,"alive":false,"pid":1,"startedAt":1,"endedAt":2,"exitCode":0,"newField":{"a":1}}',
    ]);
    expect(probe?.tail).toBe('');
    expect(probe?.state).toBe('success');
  });
});
