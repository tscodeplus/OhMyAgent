/**
 * `deliverJobUpdate` — what a job update looks like on its channel, and when a
 * channel may be spoken to at all (MyDocs/BOT_FEATURE_PLAN.md §8).
 *
 * Two rules carry the whole feature:
 *
 *  - **the trigger message id travels only where it means something.** QQ's bot
 *    API distinguishes a passive reply (addressed to the message that opened the
 *    5-minute window, no quota) from a proactive message (daily quota); Feishu,
 *    Telegram, WeChat and the WebUI have no such window, so handing them a
 *    `msg_id` would invent a second meaning for an id they cannot use.
 *  - **the downgrade is "summarise once, then stay silent".** While QQ's window
 *    is open, updates answer inside it; once it has closed, progress is dropped
 *    (spending quota on a progress line is exactly what §8 forbids) and the single
 *    completion summary goes out as one active message.
 *
 * Throttling is not tested here because it is not here: the plane emits at most
 * one `running` update per job per 3 s.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import {
  CHANNEL_CAPABILITIES,
  MILESTONE_MAX_PER_JOB,
  MILESTONE_MIN_GAP_MS,
  MILESTONE_MIN_STAGE_MS,
  PASSIVE_REPLY_CHANNELS,
  PASSIVE_WINDOW_MS,
  buildJobUpdateTarget,
  channelCapability,
  decideJobUpdateMode,
  deliverJobUpdate,
  formatJobResultText,
  formatJobUpdateText,
  selectMilestone,
  type JobUpdateTarget,
} from '../../src/channel/bot-delivery';

const STARTED_AT = 1_700_000_000_000;

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as Logger & {
    warn: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  };
}

function update(overrides: Partial<Parameters<typeof deliverJobUpdate>[1]> = {}) {
  return {
    channel: 'qq',
    chatId: 'g:123',
    jobId: 'job_1',
    phase: 'final' as const,
    text: 'job_1 finished',
    triggerMsgId: 'om_1',
    startedAt: STARTED_AT,
    ...overrides,
  };
}

describe('buildJobUpdateTarget', () => {
  it('keeps the trigger id for a channel with a passive reply window', () => {
    expect(PASSIVE_REPLY_CHANNELS).toContain('qq');
    expect(
      buildJobUpdateTarget({
        ...update({ phase: 'progress' }),
        now: STARTED_AT + 1_000,
      }),
    ).toEqual({
      channel: 'qq',
      chatId: 'g:123',
      jobId: 'job_1',
      phase: 'progress',
      mode: 'passive',
      text: 'job_1 finished',
      triggerMsgId: 'om_1',
    });
  });

  it('omits the trigger id everywhere else, and always pushes there', () => {
    for (const channel of ['feishu', 'telegram', 'wechat', 'webui']) {
      const target = buildJobUpdateTarget({
        ...update({ channel, phase: 'progress' }),
        now: STARTED_AT + 1_000,
      });
      expect(target).toMatchObject({ channel, mode: 'active' });
      expect(target && 'triggerMsgId' in target).toBe(false);
    }
  });

  it('omits the trigger id when the dispatch recorded none', () => {
    const target = buildJobUpdateTarget({
      ...update({ phase: 'final', triggerMsgId: null }),
      now: STARTED_AT + 1_000,
    });
    expect(target).toMatchObject({ channel: 'qq', mode: 'active' });
    expect(target && 'triggerMsgId' in target).toBe(false);
  });
});

describe('decideJobUpdateMode', () => {
  const within = STARTED_AT + PASSIVE_WINDOW_MS - 1;
  const outside = STARTED_AT + PASSIVE_WINDOW_MS + 1;

  it('answers inside the window when the dispatch recorded a trigger message', () => {
    expect(decideJobUpdateMode({ ...update(), now: within })).toBe('passive');
    expect(decideJobUpdateMode({ ...update({ phase: 'progress' }), now: within })).toBe('passive');
  });

  it('drops progress once the window has closed — quota is not spent on a progress line', () => {
    expect(decideJobUpdateMode({ ...update({ phase: 'progress' }), now: outside })).toBe('skip');
  });

  it('sends the completion summary as one active message after the window closes', () => {
    expect(decideJobUpdateMode({ ...update(), now: outside })).toBe('active');
  });

  it('never skips on a channel without a window', () => {
    for (const channel of ['feishu', 'telegram', 'wechat', 'webui']) {
      expect(decideJobUpdateMode({ ...update({ channel, phase: 'progress' }), now: outside })).toBe(
        'active',
      );
    }
  });
});

describe('deliverJobUpdate', () => {
  it('hands the built target to the channel sender', async () => {
    const sent: JobUpdateTarget[] = [];
    const ok = await deliverJobUpdate(
      { logger: makeLogger(), send: async (target) => void sent.push(target) },
      update({ now: STARTED_AT + 1_000 }),
    );

    expect(ok).toBe(true);
    expect(sent).toEqual([
      {
        channel: 'qq',
        chatId: 'g:123',
        jobId: 'job_1',
        phase: 'final',
        mode: 'passive',
        text: 'job_1 finished',
        triggerMsgId: 'om_1',
      },
    ]);
  });

  it('does not call the channel for a skipped update', async () => {
    const send = vi.fn(async () => {});
    const logger = makeLogger();
    const ok = await deliverJobUpdate(
      { logger, send },
      update({ phase: 'progress', now: STARTED_AT + PASSIVE_WINDOW_MS + 1 }),
    );

    expect(ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job_1', channel: 'qq' }),
      expect.stringContaining('window closed'),
    );
  });

  it('reports false when no channel sender is registered', async () => {
    const logger = makeLogger();
    const ok = await deliverJobUpdate({ logger }, update({ channel: 'feishu' }));

    expect(ok).toBe(false);
    expect(logger.debug).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('swallows a sender failure — a chat message must not fail the job record', async () => {
    const logger = makeLogger();
    const ok = await deliverJobUpdate(
      {
        logger,
        send: async () => {
          throw new Error('QQ 40054 quota exceeded');
        },
      },
      update({ now: STARTED_AT + 1_000 }),
    );

    expect(ok).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'qq', chatId: 'g:123' }),
      expect.stringContaining('job-update delivery failed'),
    );
  });
});

describe('channel capabilities', () => {
  it('keeps the passive window on the channel that has one', () => {
    expect(PASSIVE_REPLY_CHANNELS).toEqual(['qq']);
    expect(channelCapability('qq').passiveWindowMs).toBe(PASSIVE_WINDOW_MS);
    expect(channelCapability('qq').canProactive).toBe(true);
  });

  it('marks WeChat as unable to push proactively', () => {
    expect(channelCapability('wechat').canProactive).toBe(false);
  });

  it('resolves account-scoped channel keys through the base channel capability', () => {
    expect(channelCapability('qq:ops').passiveWindowMs).toBe(PASSIVE_WINDOW_MS);
    expect(channelCapability('wechat:ops').canProactive).toBe(false);
    expect(channelCapability('feishu:sales').rendersMarkdown).toBe(true);
    expect(
      decideJobUpdateMode({
        channel: 'qq:ops',
        phase: 'progress',
        triggerMsgId: 'om_1',
        startedAt: STARTED_AT,
        now: STARTED_AT + 1_000,
      }),
    ).toBe('passive');
    expect(
      decideJobUpdateMode({
        channel: 'qq:ops',
        phase: 'progress',
        triggerMsgId: 'om_1',
        startedAt: STARTED_AT,
        now: STARTED_AT + PASSIVE_WINDOW_MS + 1,
      }),
    ).toBe('skip');
  });

  it('describes editable channels as editable', () => {
    for (const channel of ['telegram', 'feishu', 'webui']) {
      expect(CHANNEL_CAPABILITIES[channel]?.canEdit).toBe(true);
    }
    expect(channelCapability('qq').canEdit).toBe(false);
  });

  it('falls back to pushable, text-only, no window for an unknown channel', () => {
    expect(channelCapability('something-new')).toEqual({
      canEdit: false,
      canProactive: true,
    });
  });
});

describe('selectMilestone', () => {
  const history = (segments: Array<{ stage: string; startedAt: number; endedAt?: number }>) =>
    segments;

  it('announces a stage that ended after at least a minute', () => {
    const selection = selectMilestone({
      stageHistory: history([
        { stage: 'tests', startedAt: 1_000, endedAt: 1_000 + MILESTONE_MIN_STAGE_MS },
      ]),
      milestonesSent: 0,
    });
    expect(selection.milestone).toEqual({
      stage: 'tests',
      durationMs: MILESTONE_MIN_STAGE_MS,
      endedAt: 1_000 + MILESTONE_MIN_STAGE_MS,
    });
  });

  it('drops a short stage but remembers it was considered', () => {
    const selection = selectMilestone({
      stageHistory: history([{ stage: 'quick', startedAt: 1_000, endedAt: 2_000 }]),
      milestonesSent: 0,
    });
    expect(selection.milestone).toBeUndefined();
    expect(selection.consideredStageStartedAt).toBe(1_000);
  });

  it('never re-announces the stage it already considered', () => {
    const selection = selectMilestone({
      stageHistory: history([{ stage: 'tests', startedAt: 1_000, endedAt: 70_000 }]),
      lastConsideredStageStartedAt: 1_000,
      milestonesSent: 0,
    });
    expect(selection).toEqual({});
  });

  it('keeps milestones three minutes apart', () => {
    const endedAt = 100_000;
    const selection = selectMilestone({
      stageHistory: history([{ stage: 'tests', startedAt: 10_000, endedAt }]),
      milestonesSent: 1,
      lastMilestoneEndedAt: endedAt - MILESTONE_MIN_GAP_MS + 1,
    });
    expect(selection.milestone).toBeUndefined();
    expect(selection.consideredStageStartedAt).toBe(10_000);
  });

  it('stops at the cap', () => {
    const selection = selectMilestone({
      stageHistory: history([{ stage: 'tests', startedAt: 1_000, endedAt: 200_000 }]),
      milestonesSent: MILESTONE_MAX_PER_JOB,
    });
    expect(selection).toEqual({});
  });

  it('ignores the stage that is still open', () => {
    const selection = selectMilestone({
      stageHistory: history([
        { stage: 'tests', startedAt: 1_000, endedAt: 70_000 },
        { stage: 'still running', startedAt: 70_000 },
      ]),
      milestonesSent: 0,
    });
    expect(selection.milestone?.stage).toBe('tests');
  });
});

describe('formatJobUpdateText', () => {
  it('renders the completion card with status, elapsed, exit code and last lines', () => {
    const text = formatJobUpdateText({
      jobId: 'job_1',
      phase: 'final',
      line: 'PASS src/checkout.test.ts',
      elapsedMs: 192_000,
      status: 'success',
      exitCode: 0,
    });

    expect(text).toContain('job_1');
    expect(text).toContain('success');
    expect(text).toContain('3m 12s');
    expect(text).toContain('exit 0');
    expect(text).toContain('PASS src/checkout.test.ts');
  });

  it('marks a job whose harness never exited instead of printing a fake code', () => {
    const text = formatJobUpdateText({
      jobId: 'job_2',
      phase: 'final',
      line: '',
      elapsedMs: 4_000,
      status: 'timeout',
      exitCode: null,
    });

    expect(text).toContain('timeout');
    expect(text).toContain('exit —');
    expect(text).toContain('(no output)');
  });

  it('keeps a progress line short — one line and the elapsed time', () => {
    const text = formatJobUpdateText({
      jobId: 'job_3',
      phase: 'progress',
      line: 'codex: running the tests',
      elapsedMs: 6_000,
    });

    expect(text).toContain('job_3');
    expect(text).toContain('6.0s');
    expect(text).toContain('codex: running the tests');
  });
});

describe('formatJobResultText', () => {
  const input = {
    jobId: 'job_9',
    line: 'tick 6\ntick 7',
    elapsedMs: 404_000,
    status: 'success' as const,
    exitCode: 0,
  };

  it('says the output is only the tail, so the chat does not read it as the whole log', () => {
    const text = formatJobResultText(input);
    expect(text).toContain('last lines of output');
    expect(text).toContain('tick 6');
    expect(text).toContain('job_9');
    // Plain channel (Telegram, Feishu text): no markdown syntax leaks through.
    expect(text).not.toContain('**');
    expect(text).not.toContain('`');
  });

  it('marks the tail label as inline code where the channel renders markdown (QQ, WeChat)', () => {
    // Probed on WeChat: inline code renders, bold/italic and fenced blocks do not.
    const text = formatJobResultText({ ...input, markdown: true });
    expect(text).toContain('`…last lines of output:`');
    expect(text).not.toContain('```');
    expect(text).toContain('tick 6');
  });
});
