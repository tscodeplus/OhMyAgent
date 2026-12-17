/**
 * Completion push (§16.3): a settled job wakes the conversation that asked.
 *
 * The numbers behind it are why these cases exist: one five-minute scan was
 * followed by 60 `worker_status` calls — 60 model rounds on a 50-round budget —
 * and a bot cancelled a healthy job because a poll could not tell "working" from
 * "hung". A wake replaces all of that with one turn that has the answer in hand.
 */

import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { createJobWaker, formatJobWakeText, type JobWakeRequest } from '../../src/bots/job-wake';
import type { WorkerJobRow } from '../../src/memory/repositories/worker-job-repository';

const silentLogger = pino({ level: 'silent' });

function row(overrides: Partial<WorkerJobRow> = {}): WorkerJobRow {
  return {
    id: 'job_1',
    bot_id: 'dev',
    worker_id: 'win',
    harness: 'codex',
    prompt: 'scan PATH',
    cwd: 'E:/Code',
    status: 'success',
    exit_code: 0,
    output_head: '',
    output_tail: 'codex\nfound 3 tools',
    output_full: null,
    session_ref: null,
    session_id: 'webui:p1',
    requested_by: 'ou_owner',
    channel: 'webui',
    chat_id: 'webui:p1',
    trigger_msg: null,
    needs_approval: false,
    started_at: 1_000,
    ended_at: 61_000,
    wake_state: null,
    wake_note: null,
    title: 'Scan PATH',
    root_job_id: 'job_1',
    round_no: 1,
    stage_log: null,
    timeout_ms: null,
    ...overrides,
  };
}

function harness(job: WorkerJobRow | undefined) {
  const runTurn = vi.fn(
    async (_request: JobWakeRequest, _text: string) => '清单如下：codex 0.176.0、claude 2.1.341。',
  );
  const deliver = vi.fn(async (_request: JobWakeRequest, _text: string) => {});
  const waker = createJobWaker(
    {
      logger: silentLogger,
      runTurn,
      deliver,
      isBusy: () => false,
      now: () => 100_000,
    },
    () => job,
  );
  return { waker, runTurn, deliver };
}

describe('formatJobWakeText', () => {
  it('gives the verdict, the tail and what to do next', () => {
    const text = formatJobWakeText({
      jobId: 'job_1',
      title: 'task job_1',
      sessionId: 'webui:p1',
      channel: 'webui',
      chatId: 'webui:p1',
      harness: 'codex',
      cwd: 'E:/Code',
      status: 'success',
      exitCode: 0,
      elapsedMs: 61_000,
      summary: 'found 3 tools',
    } satisfies JobWakeRequest);

    expect(text).toContain('job_1 has finished: success, exit 0 after 61s');
    expect(text).toContain('Output tail:\nfound 3 tools');
    // The two failure modes the old polling loop produced: a re-dispatch, and
    // another poll of a job that is already over.
    expect(text).toContain('Do not dispatch the same work again');
    expect(text).toContain('do not poll worker_status');
  });

  it('reads a cancel as a user decision, not a failure to repair', () => {
    const text = formatJobWakeText({
      jobId: 'job_3',
      title: 'task job_3',
      sessionId: 's',
      channel: 'webui',
      chatId: 'webui:p1',
      harness: 'exec',
      cwd: 'E:/Code',
      status: 'cancelled',
      exitCode: 255,
      elapsedMs: 9_000,
      summary: 'tick 4',
    });

    expect(text).toContain('job_3 was cancelled after 9s');
    // Without this the verdict reads as a broken job and the model redoes it.
    expect(text).toContain('The user stopped it on purpose');
    expect(text).toContain('do not dispatch the same work again');
  });

  it('says so when a job produced nothing at all', () => {
    const text = formatJobWakeText({
      jobId: 'job_2',
      title: 'task job_2',
      sessionId: 's',
      channel: 'feishu',
      chatId: 'oc_1',
      harness: 'claude',
      cwd: 'E:/Code',
      status: 'error',
      exitCode: 1,
      elapsedMs: 2_000,
      summary: '   ',
    });
    expect(text).toContain('It produced no output.');
    expect(text).toContain('error, exit 1');
  });
});

describe('createJobWaker', () => {
  it('runs one turn in the dispatching session and delivers its reply once', async () => {
    const { waker, runTurn, deliver } = harness(row());

    await waker('job_1');
    // A second notification for the same job is not a second answer.
    await waker('job_1');

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn.mock.calls[0][0]).toMatchObject({ jobId: 'job_1', sessionId: 'webui:p1' });
    expect(runTurn.mock.calls[0][1]).toContain('job_1 has finished');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toContain('claude 2.1.341');
  });

  it('stays silent for a job with no session, or with the wake switched off', async () => {
    // A job dispatched before v43 has no session to wake; the chat still got the card.
    const noSession = harness(row({ session_id: null }));
    await noSession.waker('job_1');
    expect(noSession.runTurn).not.toHaveBeenCalled();

    const offTurn = vi.fn(async () => 'x');
    const off = createJobWaker(
      {
        logger: silentLogger,
        runTurn: offTurn,
        deliver: vi.fn(async () => {}),
        isBusy: () => false,
        shouldWake: () => false,
      },
      () => row(),
    );
    await off('job_1');
    expect(offTurn).not.toHaveBeenCalled();
  });

  it('stays silent when the dispatch already returned the result', async () => {
    const runTurn = vi.fn(async () => 'x');
    const notifyRunning = vi.fn(() => true);
    const waker = createJobWaker(
      {
        logger: silentLogger,
        runTurn,
        deliver: vi.fn(async () => {}),
        notifyRunning,
        isBusy: () => true,
        alreadyAnswered: (jobId) => jobId === 'job_1',
      },
      () => row(),
    );

    // The 30 s grace returned the tail inside the dispatching turn (§16.3): a
    // steer would ask the model to answer what it has already answered.
    await waker('job_1');
    expect(runTurn).not.toHaveBeenCalled();
    expect(notifyRunning).not.toHaveBeenCalled();
  });

  it('steers the notice into a running turn instead of dropping it', async () => {
    // What actually happened in the first three runs: the model dispatches, keeps
    // polling, the job ends mid-turn, and the wake used to be dropped.
    const runTurn = vi.fn(async () => 'x');
    const deliver = vi.fn(async () => {});
    const notifyRunning = vi.fn((_request: JobWakeRequest, _text: string) => true);
    const waker = createJobWaker(
      {
        logger: silentLogger,
        runTurn,
        deliver,
        notifyRunning,
        isBusy: () => true,
      },
      () => row(),
    );

    await waker('job_1');

    expect(notifyRunning).toHaveBeenCalledTimes(1);
    expect(notifyRunning.mock.calls[0][1]).toContain('job_1 has finished');
    // One answer, in the turn that asked — no second turn, no second message.
    expect(runTurn).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('runs a wake turn when the busy session turns out to be idle', async () => {
    // `isBusy` said mid-turn, `notifyRunning` found no live turn: the turn ended in
    // between. Dropping the notice there is what lost completions; the fall-through
    // is exactly what an idle session needs.
    const runTurn = vi.fn(async () => '答复');
    const deliver = vi.fn(async () => {});
    const waker = createJobWaker(
      {
        logger: silentLogger,
        runTurn,
        deliver,
        notifyRunning: () => false,
        isBusy: () => true,
      },
      () => row(),
    );

    await waker('job_1');
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('records a still-busy turn as failed instead of pretending it was delivered', async () => {
    const runTurn = vi.fn(async () => {
      throw new Error('SessionBusyError: session is mid-turn');
    });
    const recordWake = vi.fn();
    const waker = createJobWaker(
      {
        logger: silentLogger,
        runTurn,
        deliver: vi.fn(async () => {}),
        notifyRunning: () => false,
        isBusy: () => true,
        recordWake,
      },
      () => row(),
    );

    await waker('job_1');
    expect(recordWake).toHaveBeenCalledWith('job_1', 'failed', 'turn');
  });

  it('absorbs a failed turn or delivery instead of failing the job', async () => {
    const runTurn = vi.fn(async () => {
      throw new Error('provider down');
    });
    const deliver = vi.fn(async () => {});
    const waker = createJobWaker(
      { logger: silentLogger, runTurn, deliver, isBusy: () => false },
      () => row(),
    );

    await expect(waker('job_1')).resolves.toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('does not deliver an empty reply', async () => {
    const runTurn = vi.fn(async () => '   ');
    const deliver = vi.fn(async () => {});
    const waker = createJobWaker(
      { logger: silentLogger, runTurn, deliver, isBusy: () => false },
      () => row(),
    );

    await waker('job_1');
    expect(deliver).not.toHaveBeenCalled();
  });
});

/**
 * v44: the outcome is a row, not a log line.
 *
 * A wake that only existed in memory lost the notice whenever the process died
 * between "job settled" and "session told". Recording the outcome is what lets the
 * next boot tell "never told" (`pending`) from "already answered" (`woken`).
 */
describe('createJobWaker wake outcomes', () => {
  function build(overrides: {
    job?: Partial<WorkerJobRow>;
    busy?: boolean;
    steered?: boolean;
    text?: string;
    throwOnTurn?: boolean;
  }) {
    const recordWake = vi.fn();
    const runTurn = vi.fn(async () =>
      overrides.throwOnTurn ? Promise.reject(new Error('boom')) : (overrides.text ?? '答复'),
    );
    const deliver = vi.fn(async () => {});
    const waker = createJobWaker(
      {
        logger: silentLogger,
        runTurn,
        deliver,
        recordWake,
        isBusy: () => overrides.busy ?? false,
        ...(overrides.busy !== undefined
          ? { notifyRunning: () => overrides.steered ?? false }
          : {}),
      },
      () => row(overrides.job),
    );
    return { waker, recordWake, runTurn, deliver };
  }

  it('marks an answered wake `woken`', async () => {
    const { waker, recordWake } = build({});
    await waker('job_1');
    expect(recordWake).toHaveBeenCalledWith('job_1', 'woken', 'answered');
  });

  it('marks a steered notice `woken` and a silence `woken/empty`', async () => {
    const steered = build({ busy: true, steered: true });
    await steered.waker('job_1');
    expect(steered.recordWake).toHaveBeenCalledWith('job_1', 'woken', 'steered');

    const quiet = build({ text: '  ' });
    await quiet.waker('job_1');
    expect(quiet.recordWake).toHaveBeenCalledWith('job_1', 'woken', 'empty');
  });

  it('marks the refusals `skipped` with their reason', async () => {
    const noSession = build({ job: { session_id: null } });
    await noSession.waker('job_1');
    expect(noSession.recordWake).toHaveBeenCalledWith('job_1', 'skipped', 'no-session');

    const answered = createJobWaker(
      {
        logger: silentLogger,
        runTurn: vi.fn(async () => 'x'),
        deliver: vi.fn(async () => {}),
        isBusy: () => false,
        alreadyAnswered: () => true,
        recordWake: vi.fn(),
      },
      () => row(),
    );
    const recordWake = vi.fn();
    const off = createJobWaker(
      {
        logger: silentLogger,
        runTurn: vi.fn(async () => 'x'),
        deliver: vi.fn(async () => {}),
        isBusy: () => false,
        shouldWake: () => false,
        recordWake,
      },
      () => row(),
    );
    await answered('job_1');
    await off('job_1');
    expect(recordWake).toHaveBeenCalledWith('job_1', 'skipped', 'off');
  });

  it('records a delivery failure as `woken/undelivered` — the answer is persisted', async () => {
    const recordWake = vi.fn();
    const waker = createJobWaker(
      {
        logger: silentLogger,
        runTurn: vi.fn(async () => '答复'),
        deliver: vi.fn(async () => {
          throw new Error('channel down');
        }),
        isBusy: () => false,
        recordWake,
      },
      () => row(),
    );
    await waker('job_1');
    expect(recordWake).toHaveBeenCalledWith('job_1', 'woken', 'undelivered');
  });
});

describe('formatJobWakeText on an interrupted job', () => {
  it('says the outcome is unknown rather than reporting a failure', () => {
    const text = formatJobWakeText({
      jobId: 'job_9',
      title: 'task job_9',
      sessionId: 'webui:p1',
      channel: 'webui',
      chatId: 'webui:p1',
      harness: 'codex',
      cwd: 'E:/Code',
      status: 'orphaned',
      exitCode: null,
      elapsedMs: 240_000,
      summary: '',
    });
    expect(text).toContain('was interrupted after 240s');
    expect(text).toContain('whether it finished on the worker side is unknown');
    expect(text).toContain('check the worker or dispatch it again');
  });

  it('says nothing ran for a queued job, so a re-dispatch is safe', () => {
    // `never_started` is the one note that changes the message: telling the user
    // "outcome unknown" would send them to check a worker that never received it.
    const text = formatJobWakeText({
      jobId: 'job_queued',
      title: 'task job_queued',
      sessionId: 'webui:proj',
      channel: 'webui',
      chatId: 'webui:proj',
      harness: 'codex',
      cwd: 'E:/Code/shop',
      status: 'orphaned',
      exitCode: null,
      elapsedMs: 3_000,
      summary: '',
      note: 'never_started',
    });
    expect(text).toContain('never started');
    expect(text).toContain('dispatching it again is safe');
    expect(text).not.toContain('whether it finished on the worker side is unknown');
  });
});
