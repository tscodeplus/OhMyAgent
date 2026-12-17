/**
 * The Feishu job-update delivery client: Feishu can edit a message, so one job
 * owns one chat message and every later update rewrites it (§18). A failed edit
 * (message too old, recalled) must fall back to a fresh message, never lose the
 * update.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from 'pino';
import { createFeishuCronDelivery } from '../../src/app/composers/channel-services.js';
import type { FeishuClient } from '../../extensions/channel-feishu/feishu-client.js';

function makeLogger(): Logger {
  return { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as Logger;
}

function makeClient() {
  let nextId = 1;
  return {
    sendMessage: vi.fn(async () => ({
      code: 0,
      msg: 'ok',
      data: { message_id: `om_${nextId++}` },
    })),
    updateMessage: vi.fn(async () => {}),
    createCard: vi.fn(async () => 'card_1'),
    sendCardByCardId: vi.fn(async () => 'om_card'),
  };
}

describe('createFeishuCronDelivery', () => {
  let client: ReturnType<typeof makeClient>;
  let logger: Logger;
  let delivery: ReturnType<typeof createFeishuCronDelivery>;

  beforeEach(() => {
    client = makeClient();
    logger = makeLogger();
    delivery = createFeishuCronDelivery(
      client as unknown as FeishuClient,
      {
        showModel: true,
        showAgentName: true,
      } as any,
      logger,
    );
  });

  function update(
    overrides: Partial<Parameters<NonNullable<typeof delivery.deliverJobUpdate>>[0]> = {},
  ) {
    return {
      chatId: 'chat-1',
      text: '▶ Task started',
      jobId: 'job_1',
      phase: 'progress' as const,
      mode: 'active' as const,
      ...overrides,
    };
  }

  it('sends the first update as a plain text message', async () => {
    await delivery.deliverJobUpdate!(update());

    expect(client.sendMessage).toHaveBeenCalledOnce();
    expect(client.sendMessage).toHaveBeenCalledWith({
      receive_id_type: 'chat_id',
      receive_id: 'chat-1',
      msg_type: 'text',
      content: JSON.stringify({ text: '▶ Task started' }),
    });
    expect(client.updateMessage).not.toHaveBeenCalled();
  });

  it('edits the same message for later updates of the same job', async () => {
    await delivery.deliverJobUpdate!(update());
    await delivery.deliverJobUpdate!(update({ text: '· Stage build' }));

    expect(client.sendMessage).toHaveBeenCalledOnce();
    expect(client.updateMessage).toHaveBeenCalledOnce();
    expect(client.updateMessage).toHaveBeenCalledWith('om_1', 'text', { text: '· Stage build' });
  });

  it('keeps jobs apart: a second job gets its own message', async () => {
    await delivery.deliverJobUpdate!(update());
    await delivery.deliverJobUpdate!(update({ jobId: 'job_2', text: '▶ Task started' }));

    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(client.updateMessage).not.toHaveBeenCalled();
  });

  it('falls back to a new message when the edit fails, and edits the new one afterwards', async () => {
    await delivery.deliverJobUpdate!(update());
    client.updateMessage.mockRejectedValueOnce(new Error('message too old'));

    await delivery.deliverJobUpdate!(update({ text: '· Stage test' }));
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalled();

    await delivery.deliverJobUpdate!(update({ text: '■ Result' }));
    expect(client.updateMessage).toHaveBeenLastCalledWith('om_2', 'text', { text: '■ Result' });
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('forgets the message once the result is out', async () => {
    await delivery.deliverJobUpdate!(update());
    await delivery.deliverJobUpdate!(update({ phase: 'final', text: '■ Result' }));

    expect(client.updateMessage).toHaveBeenCalledOnce();

    // A late (queued) result for the same job starts a fresh message instead of
    // editing the finished one.
    await delivery.deliverJobUpdate!(update({ phase: 'final', text: '■ Result (resent)' }));
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('sends the result as a new message when no message was tracked', async () => {
    await delivery.deliverJobUpdate!(update({ phase: 'final', text: '■ Result' }));

    expect(client.sendMessage).toHaveBeenCalledOnce();
    expect(client.updateMessage).not.toHaveBeenCalled();
  });
});
