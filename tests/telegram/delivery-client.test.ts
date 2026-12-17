import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTelegramDeliveryClient } from '../../extensions/channel-telegram/delivery-client.js';

/**
 * Telegram can edit a message, so a job's updates live in one message: the
 * first sends it, the rest edit it, and an edit that Telegram refuses (message
 * too old, deleted) falls back to a new message.
 */

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

function makeApi() {
  let nextMessageId = 100;
  const sendMessage = vi.fn(async (_chatId: number, _html: string, _options: unknown) => ({
    message_id: nextMessageId++,
  }));
  const editMessageText = vi.fn(async () => true);
  return { api: { sendMessage, editMessageText } as any, sendMessage, editMessageText };
}

function update(overrides: Record<string, unknown> = {}) {
  return {
    chatId: '42',
    text: '▶ job started',
    jobId: 'job_1',
    phase: 'progress' as const,
    mode: 'active' as const,
    ...overrides,
  };
}

describe('telegram delivery client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the first update and edits the same message for later ones', async () => {
    const { api, sendMessage, editMessageText } = makeApi();
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliverJobUpdate!(update());
    await client.deliverJobUpdate!(update({ text: '· stage one' }));
    await client.deliverJobUpdate!(update({ text: '■ done', phase: 'final' }));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      42,
      '▶ job started',
      expect.objectContaining({ parse_mode: 'HTML' }),
    );
    expect(editMessageText).toHaveBeenNthCalledWith(
      1,
      42,
      100,
      '· stage one',
      expect.objectContaining({ parse_mode: 'HTML' }),
    );
    expect(editMessageText).toHaveBeenNthCalledWith(
      2,
      42,
      100,
      '■ done',
      expect.objectContaining({ parse_mode: 'HTML' }),
    );
  });

  it('falls back to a new message when the edit fails, and edits that one afterwards', async () => {
    const { api, sendMessage, editMessageText } = makeApi();
    editMessageText.mockRejectedValueOnce(new Error('message is too old'));
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliverJobUpdate!(update());
    await client.deliverJobUpdate!(update({ text: '· stage one' }));
    await client.deliverJobUpdate!(update({ text: '· stage two' }));

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(editMessageText).toHaveBeenNthCalledWith(
      1,
      42,
      100,
      '· stage one',
      expect.objectContaining({ parse_mode: 'HTML' }),
    );
    expect(editMessageText).toHaveBeenNthCalledWith(
      2,
      42,
      101,
      '· stage two',
      expect.objectContaining({ parse_mode: 'HTML' }),
    );
  });

  it('starts a new message for a different job', async () => {
    const { api, sendMessage } = makeApi();
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliverJobUpdate!(update({ jobId: 'job_1' }));
    await client.deliverJobUpdate!(update({ jobId: 'job_2' }));

    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('forgets a finished job, so a late duplicate starts a new message', async () => {
    const { api, sendMessage, editMessageText } = makeApi();
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliverJobUpdate!(update());
    await client.deliverJobUpdate!(update({ text: '■ done', phase: 'final' }));
    await client.deliverJobUpdate!(update({ text: '■ done again', phase: 'final' }));

    expect(editMessageText).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('does not resend an update whose text did not change', async () => {
    const { api, sendMessage, editMessageText } = makeApi();
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliverJobUpdate!(update());
    await client.deliverJobUpdate!(update());

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(editMessageText).not.toHaveBeenCalled();
  });

  it('escapes job output and converts its markdown to Telegram HTML', async () => {
    const { api, sendMessage } = makeApi();
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliverJobUpdate!(
      update({ text: '■ Result\n`…last lines of output:`\na < b && c\njob job_1' }),
    );

    const [, html] = sendMessage.mock.calls[0] as [number, string, unknown];
    expect(html).toContain('<code>…last lines of output:</code>');
    expect(html).toContain('a &lt; b &amp;&amp; c');
    expect(html).not.toContain('< b');
  });

  it('warns and sends nothing for an invalid chat id', async () => {
    const { api, sendMessage } = makeApi();
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliverJobUpdate!(update({ chatId: 'not-a-number' }));

    expect(sendMessage).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('keeps deliver and deliverNotice sending plain text', async () => {
    const { api, sendMessage } = makeApi();
    const client = createTelegramDeliveryClient({ api, logger });

    await client.deliver({
      chatId: '42',
      text: 'cron result',
      modelLabel: 'provider/model',
      agentName: 'Agent',
      footer: { showAgentName: false, showModel: false } as any,
    });
    await client.deliverNotice!({ chatId: '42', text: 'notice' });

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]).toEqual([
      42,
      'notice',
      expect.objectContaining({ link_preview_options: { is_disabled: true } }),
    ]);
  });
});
