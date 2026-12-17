import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupMessageHandlers } from '../../extensions/channel-telegram/message-handler.js';
import type { TelegramConfig } from '../../extensions/channel-telegram/telegram-types.js';
import { i18n } from '../../src/i18n/index.js';

/**
 * §18: this deployment answers private chats only. A group message gets one
 * polite refusal per group per hour (GroupGate) and never reaches the agent.
 */

const baseConfig: TelegramConfig = {
  botName: 'Test Bot',
  botToken: 'token',
  mode: 'polling',
  webhookPort: 8443,
  allowedUsers: [],
  allowedGroups: [],
  streamMode: 'edit',
  textLimit: 4096,
  streamIntervalMs: 500,
};

function setup() {
  const handlers = new Map<string, (ctx: any) => Promise<void>>();
  const bot = {
    use: vi.fn(),
    catch: vi.fn(),
    on: vi.fn((events: string | string[], handler: (ctx: any) => Promise<void>) => {
      for (const event of Array.isArray(events) ? events : [events]) handlers.set(event, handler);
    }),
    api: {
      getFile: vi.fn(),
      editMessageText: vi.fn(),
      sendMessage: vi.fn(),
    },
  };
  const agentService = {
    execute: vi.fn(async () => undefined),
    isRunning: vi.fn(() => false),
    steer: vi.fn(),
    resolveFirstPendingQuestion: vi.fn(() => false),
  };
  const api = {
    getConfig: () => ({
      footer: {},
      tools: { fileRead: { allowedRoots: [], deniedPatterns: [] } },
    }),
    getService: vi.fn(() => undefined),
  };
  setupMessageHandlers(
    bot as any,
    baseConfig,
    agentService as any,
    {} as any,
    { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    api as any,
  );
  return {
    text: handlers.get('message:text')!,
    media: handlers.get('message:photo')!,
    agentService,
  };
}

function messageCtx(type: 'private' | 'group' | 'supergroup', text = 'hello') {
  const chat = { id: type === 'private' ? 123 : -100, type };
  return {
    me: { username: 'agentbot' },
    chat,
    message: { message_id: 1, chat, from: { id: 456 }, text },
    reply: vi.fn(async () => ({ message_id: 2 })),
  };
}

describe('telegram group gate', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('refuses a group message and never reaches the agent', async () => {
    const { text, agentService } = setup();
    const ctx = messageCtx('group');

    await text(ctx);

    expect(ctx.reply).toHaveBeenCalledWith(i18n.t('bots:group.refused'));
    expect(agentService.execute).not.toHaveBeenCalled();
  });

  it('refuses a supergroup message too', async () => {
    const { text, agentService } = setup();
    const ctx = messageCtx('supergroup', '/start');

    await text(ctx);

    expect(ctx.reply).toHaveBeenCalledWith(i18n.t('bots:group.refused'));
    expect(agentService.execute).not.toHaveBeenCalled();
  });

  it('refuses a group media message and never reaches the agent', async () => {
    const { media, agentService } = setup();
    const ctx = messageCtx('group');
    (ctx.message as any).photo = [{ file_id: 'photo-id' }];

    await media(ctx);

    expect(ctx.reply).toHaveBeenCalledWith(i18n.t('bots:group.refused'));
    expect(agentService.execute).not.toHaveBeenCalled();
  });

  it('stays silent within the hour and refuses again after it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { text } = setup();

    const first = messageCtx('group');
    await text(first);
    expect(first.reply).toHaveBeenCalledTimes(1);

    const second = messageCtx('group');
    await text(second);
    expect(second.reply).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2026-01-01T01:00:01Z'));
    const third = messageCtx('group');
    await text(third);
    expect(third.reply).toHaveBeenCalledTimes(1);
  });

  it('leaves private chats unchanged', async () => {
    const { text, agentService } = setup();
    const ctx = messageCtx('private');

    await text(ctx);

    expect(ctx.reply).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(agentService.execute).toHaveBeenCalled());
  });
});
