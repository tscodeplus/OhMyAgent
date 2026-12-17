import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import channelWechat from '../../extensions/channel-wechat/index.js';
import { getTokenForCron } from '../../extensions/channel-wechat/message-handler.js';
import { sendChunkedText } from '../../extensions/channel-wechat/wechat-sender.js';
import type { ExtensionAPI } from '../../src/extensions/types.js';
import type { CronDeliveryClient, CronDeliveryRegistry } from '../../src/cron/delivery-registry.js';

vi.mock('../../extensions/channel-wechat/message-handler.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../extensions/channel-wechat/message-handler.js')>();
  return { ...actual, getTokenForCron: vi.fn() };
});

vi.mock('../../extensions/channel-wechat/wechat-sender.js', () => ({
  sendChunkedText: vi.fn(),
  sendMessage: vi.fn(),
}));

const logger = pino({ level: 'silent' });

/** Run the extension against a fake API and return the cron delivery client it registers. */
function registerExtension(): CronDeliveryClient {
  let client: CronDeliveryClient | undefined;
  const cronRegistry: Partial<CronDeliveryRegistry> = {
    register: (_channel, registered) => {
      client = registered;
    },
  };
  const api = {
    getConfig: () => ({ wechat: { botToken: 'bot-token', apiBase: 'https://ilink.example' } }),
    getLogger: () => logger,
    getService: (name: string) => {
      if (name === 'agentService') return {};
      if (name === 'cronDeliveryRegistry') return cronRegistry;
      return undefined;
    },
    registerChannel: () => undefined,
  } as unknown as ExtensionAPI;

  channelWechat(api);
  if (!client) throw new Error('extension did not register a WeChat delivery client');
  return client;
}

describe('WeChat job-update delivery', () => {
  let client: CronDeliveryClient;

  beforeEach(() => {
    client = registerExtension();
  });

  afterEach(() => {
    vi.mocked(getTokenForCron).mockReset();
    vi.mocked(sendChunkedText).mockReset();
  });

  it('reports failure when the chat has no valid context token', async () => {
    vi.mocked(getTokenForCron).mockReturnValue(null);

    await expect(
      client.deliverJobUpdate?.({
        chatId: 'user-1',
        text: 'result',
        jobId: 'job_1',
        phase: 'final',
        mode: 'active',
      }),
    ).rejects.toThrow(/no valid context token/);
    expect(sendChunkedText).not.toHaveBeenCalled();
  });

  it('sends with the stored context token when one exists', async () => {
    vi.mocked(getTokenForCron).mockReturnValue({ token: 'context-1', toUserId: 'user-1' });
    vi.mocked(sendChunkedText).mockResolvedValue(['chunk']);

    await client.deliverJobUpdate?.({
      chatId: 'user-1',
      text: 'result',
      jobId: 'job_1',
      phase: 'final',
      mode: 'passive',
      triggerMsgId: 'msg-1',
    });

    expect(sendChunkedText).toHaveBeenCalledWith(
      'https://ilink.example',
      'bot-token',
      'user-1',
      'context-1',
      'result',
      2048,
      logger,
    );
  });

  it('reports failure when every chunk failed to send', async () => {
    vi.mocked(getTokenForCron).mockReturnValue({ token: 'context-1', toUserId: 'user-1' });
    vi.mocked(sendChunkedText).mockResolvedValue([]);

    await expect(
      client.deliverJobUpdate?.({
        chatId: 'user-1',
        text: 'result',
        jobId: 'job_1',
        phase: 'final',
        mode: 'active',
      }),
    ).rejects.toThrow(/all chunks failed/);
  });
});
