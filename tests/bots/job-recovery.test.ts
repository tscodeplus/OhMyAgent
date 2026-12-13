/**
 * Restart recovery (§7.5): what the boot does with jobs a previous process left
 * running.
 *
 * The rule being pinned: the worker is asked before "unknown" is reported. A job
 * that finished after the phone died is settled with its real exit code; one that
 * is still running is watched to the end; only a job with no trace keeps the
 * sweep's honest "nobody knows".
 */

import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import {
  WorkerJobRepository,
  type WorkerJobRow,
} from '../../src/memory/repositories/worker-job-repository';
import { JobRecovery } from '../../src/bots/job-recovery';
import type { WorkerJobProbe } from '../../src/bots/job-probe';

const silentLogger = pino({ level: 'silent' });

function setup(): { db: Database.Database; jobs: WorkerJobRepository; close: () => void } {
  const db = openDatabase(':memory:');
  const jobs = new WorkerJobRepository(db);
  return { db, jobs, close: () => db.close() };
}

function insertRow(
  jobs: WorkerJobRepository,
  overrides: { id?: string; status?: 'running' | 'queued' } = {},
): WorkerJobRow {
  const id = overrides.id ?? 'job_lost';
  jobs.insert({
    id,
    botId: 'dev',
    workerId: 'win',
    harness: 'codex',
    prompt: 'scan the registry',
    cwd: 'E:/Code',
    channel: 'webui',
    chatId: 'webui:proj',
    requestedBy: 'owner',
    status: overrides.status ?? 'running',
    triggerMsg: null,
    startedAt: Date.now() - 60_000,
    sessionId: 'webui:proj',
  });
  return jobs.findById(id)!;
}

function probe(overrides: Partial<WorkerJobProbe> = {}): WorkerJobProbe {
  return {
    found: true,
    alive: false,
    pid: 111,
    startedAt: Date.now() - 60_000,
    endedAt: Date.now() - 5_000,
    exitCode: 0,
    tail: 'Installed: winget 1.9',
    state: 'success',
    ...overrides,
  };
}

describe('job recovery', () => {
  it('settles a job that finished on the worker after the phone died', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const wake = vi.fn(async () => {});
    const recovery = new JobRecovery({
      probe: async () => probe({ exitCode: 0 }),
      jobs,
      wake,
      logger: silentLogger,
    });

    const report = await recovery.recover([row]);

    expect(report).toMatchObject({ settled: 1, watching: 0, unknown: 0 });
    const settled = jobs.findById(row.id)!;
    expect(settled.status).toBe('success');
    expect(settled.exit_code).toBe(0);
    expect(settled.ended_at).not.toBeNull();
    expect(settled.output_tail).toContain('winget 1.9');
    // The notice is owed, and the note says where the verdict came from.
    expect(settled.wake_state).toBe('pending');
    expect(settled.wake_note).toBe('recovered_after_restart');
    // A settled row is delivered by the wake pass that runs after recovery.
    expect(wake).not.toHaveBeenCalled();
    close();
  });

  it('records a failed job as an error with the worker’s exit code', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const recovery = new JobRecovery({
      probe: async () => probe({ state: 'error', exitCode: 1603, tail: 'fatal error 1603' }),
      jobs,
      wake: async () => {},
      logger: silentLogger,
    });

    await recovery.recover([row]);

    const settled = jobs.findById(row.id)!;
    expect(settled.status).toBe('error');
    expect(settled.exit_code).toBe(1603);
    close();
  });

  it('re-attaches to a job still running, then settles and wakes it', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const wake = vi.fn(async () => {});
    let calls = 0;
    const recovery = new JobRecovery({
      probe: async () => {
        calls += 1;
        return calls === 1
          ? probe({
              state: 'running',
              alive: true,
              endedAt: null,
              exitCode: null,
              tail: 'copying…',
            })
          : probe({ exitCode: 0, tail: 'done' });
      },
      jobs,
      wake,
      logger: silentLogger,
      watchIntervalMs: 5,
    });

    const report = await recovery.recover([row]);
    expect(report.watching).toBe(1);
    // Still `running` — the worker is demonstrably working on it.
    expect(jobs.findById(row.id)!.status).toBe('running');

    await vi.waitFor(() => expect(wake).toHaveBeenCalledWith(row.id), { timeout: 2_000 });
    const settled = jobs.findById(row.id)!;
    expect(settled.status).toBe('success');
    expect(settled.output_tail).toBe('done');
    recovery.stop();
    close();
  });

  it('says nothing ran for a queued row and wakes the chat to offer a re-dispatch', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs, { status: 'queued' });
    const probeSpy = vi.fn(async () => probe());
    const wake = vi.fn(async () => {});
    const recovery = new JobRecovery({
      probe: probeSpy,
      jobs,
      wake,
      logger: silentLogger,
    });

    const report = await recovery.recover([row]);

    expect(report.unknown).toBe(1);
    // A queued job never reached the worker: probing it would be guessing.
    expect(probeSpy).not.toHaveBeenCalled();
    expect(jobs.findById(row.id)!.wake_note).toBe('never_started');
    // The row never runs, so no completion wake can fire: recovery delivers it.
    expect(wake).toHaveBeenCalledWith(row.id);
    close();
  });

  it('keeps "unknown" for a job with no trace on the worker', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const recovery = new JobRecovery({
      probe: async () => undefined,
      jobs,
      wake: async () => {},
      logger: silentLogger,
    });

    const report = await recovery.recover([row]);

    expect(report.unknown).toBe(1);
    expect(jobs.findById(row.id)!.status).toBe('orphaned');
    close();
  });

  it('names a vanished runner instead of reporting success or failure', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const recovery = new JobRecovery({
      probe: async () => probe({ state: 'lost', endedAt: null, exitCode: null }),
      jobs,
      wake: async () => {},
      logger: silentLogger,
    });

    await recovery.recover([row]);

    const row2 = jobs.findById(row.id)!;
    expect(row2.status).toBe('orphaned');
    expect(row2.wake_note).toBe('runner_vanished');
    close();
  });

  it('stops watching at the limit and tells the conversation what it knows', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const wake = vi.fn(async () => {});
    const recovery = new JobRecovery({
      probe: async () => probe({ state: 'running', alive: true, endedAt: null, exitCode: null }),
      jobs,
      wake,
      logger: silentLogger,
      watchIntervalMs: 5,
      watchLimitMs: 20,
    });

    await recovery.recover([row]);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledWith(row.id), { timeout: 2_000 });
    expect(jobs.findById(row.id)!.wake_note).toBe('watch_limit_reached');
    recovery.stop();
    close();
  });

  it('never throws out of a probe failure — the sweep verdict stands', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const recovery = new JobRecovery({
      probe: async () => {
        throw new Error('ssh: connect to host 192.168.1.203 port 8022: Connection timed out');
      },
      jobs,
      wake: async () => {},
      logger: silentLogger,
    });

    const report = await recovery.recover([row]);

    expect(report.unknown).toBe(1);
    close();
  });

  it('stop() clears timers so a shutdown does not keep probing', async () => {
    const { jobs, close } = setup();
    const row = insertRow(jobs);
    const probeSpy = vi.fn(async () =>
      probe({ state: 'running', alive: true, endedAt: null, exitCode: null }),
    );
    const recovery = new JobRecovery({
      probe: probeSpy,
      jobs,
      wake: async () => {},
      logger: silentLogger,
      watchIntervalMs: 5,
    });

    await recovery.recover([row]);
    const afterFirst = probeSpy.mock.calls.length;
    recovery.stop();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(probeSpy.mock.calls.length).toBe(afterFirst);
    close();
  });
});
