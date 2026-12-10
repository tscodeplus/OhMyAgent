/**
 * `deliverJobUpdate` — the part of channel delivery that is *not* a quota policy
 * (MyDocs/BOT_FEATURE_PLAN.md §8).
 *
 * The rule under test is small and load-bearing: the trigger message id travels
 * only to a channel that has a passive-reply window (QQ), because on every other
 * channel a `msg_id` is a second meaning invented for an id they cannot use. The
 * window accounting itself is a later lane; what must be right now is the shape
 * the future caller will hand to a channel client.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import {
  PASSIVE_REPLY_CHANNELS,
  buildJobUpdateTarget,
  deliverJobUpdate,
  type JobUpdateTarget,
} from '../../src/channel/bot-delivery';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as Logger & {
    warn: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  };
}

describe('buildJobUpdateTarget', () => {
  it('keeps the trigger id for a channel with a passive reply window', () => {
    expect(PASSIVE_REPLY_CHANNELS).toContain('qq');
    expect(
      buildJobUpdateTarget({ channel: 'qq', chatId: 'g:123', text: 'done', triggerMsgId: 'om_1' }),
    ).toEqual({ channel: 'qq', chatId: 'g:123', text: 'done', triggerMsgId: 'om_1' });
  });

  it('omits the trigger id everywhere else', () => {
    for (const channel of ['feishu', 'telegram', 'wechat', 'webui']) {
      const target = buildJobUpdateTarget({
        channel,
        chatId: 'oc_123',
        text: 'done',
        triggerMsgId: 'om_1',
      });
      expect(target).toEqual({ channel, chatId: 'oc_123', text: 'done' });
      expect('triggerMsgId' in target).toBe(false);
    }
  });

  it('omits the trigger id when the dispatch recorded none', () => {
    expect(
      buildJobUpdateTarget({ channel: 'qq', chatId: 'g:123', text: 'done', triggerMsgId: null }),
    ).toEqual({ channel: 'qq', chatId: 'g:123', text: 'done' });
  });
});

describe('deliverJobUpdate', () => {
  it('hands the built target to the channel sender', async () => {
    const sent: JobUpdateTarget[] = [];
    const ok = await deliverJobUpdate(
      { logger: makeLogger(), send: async (target) => void sent.push(target) },
      { channel: 'qq', chatId: 'g:123', text: 'job_1 finished', triggerMsgId: 'om_1' },
    );

    expect(ok).toBe(true);
    expect(sent).toEqual([
      { channel: 'qq', chatId: 'g:123', text: 'job_1 finished', triggerMsgId: 'om_1' },
    ]);
  });

  it('reports false when no channel sender is wired yet (MVP-1 owns that)', async () => {
    const logger = makeLogger();
    const ok = await deliverJobUpdate(
      { logger },
      { channel: 'feishu', chatId: 'oc_123', text: 'job_1 finished' },
    );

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
      { channel: 'qq', chatId: 'g:123', text: 'job_1 finished', triggerMsgId: 'om_1' },
    );

    expect(ok).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'qq', chatId: 'g:123' }),
      expect.stringContaining('job-update delivery failed'),
    );
  });
});
