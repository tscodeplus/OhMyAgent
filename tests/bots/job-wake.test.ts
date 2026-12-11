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

  it('says so when a job produced nothing at all', () => {
    const text = formatJobWakeText({
      jobId: 'job_2',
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

  it('drops the wake when a busy session cannot be steered either', async () => {
    const runTurn = vi.fn(async () => 'x');
    const waker = createJobWaker(
      {
        logger: silentLogger,
        runTurn,
        deliver: vi.fn(async () => {}),
        notifyRunning: () => false,
        isBusy: () => true,
      },
      () => row(),
    );

    await waker('job_1');
    expect(runTurn).not.toHaveBeenCalled();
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
