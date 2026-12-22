// ---------------------------------------------------------------------------
// channel-qq extension entry point.
//
// Registers a ChannelAdapter that bridges QQ Bot API v2 WebSocket events
// (api.sgroup.qq.com) into OhMyAgent's unified agent pipeline.
//
// This is the official QQ Bot API v2 protocol (used by OpenClaw, OpenHanako),
// NOT OneBot v11.
//
// Architecture:
//   index.ts          — entry point, ChannelAdapter lifecycle
//   qq-auth.ts        — OAuth2 token management + gateway URL discovery
//   qq-gateway.ts     — WebSocket lifecycle (Hello/Identify/Ready/Heartbeat/Resume)
//   message-handler.ts— Event routing, command interception, agent execution
//   qq-dispatcher.ts  — ReplyDispatcher for agent streaming output
//   send-message.ts   — QQ REST API send utilities (chunking, markdown, media)
//   message-context.ts— QQWsPayload → ChannelContext translation
//   group-handler.ts  — Group @-mention detection
//   qq-config.ts      — Configuration defaults
// ---------------------------------------------------------------------------

import type { ExtensionAPI } from '../../src/extensions/types.js';
import type { CommandDeps } from '../../src/commands/command-handler.js';
import type { ChannelAdapter, ChannelContext, ReplyContent } from '../../src/channel/types.js';
import type { AgentService } from '../../src/agent/agent-service.js';
import type { CronDeliveryRegistry } from '../../src/cron/delivery-registry.js';
import type { FastifyInstance } from 'fastify';
import type { QrSessionStore } from '../../src/channel/qr-session-store.js';
import type { BotIdentityRegistry } from '../../src/channel/bot-identity.js';
import { resolveQQConfig } from './qq-config.js';
import { QQAuth } from './qq-auth.js';
import { QQGateway } from './qq-gateway.js';
import { setupMessageHandlers } from './message-handler.js';
import { sendReply, sendChunkedText, sendJobUpdateText, type QQTarget } from './send-message.js';
import type { QQConfig } from './qq-types.js';
import { registerQqQrRoutes } from './qq-qr.js';
import { createQQUserQuestionSender } from './user-question-sender.js';
import type { UserQuestionSender } from '../../src/agent/user-question-port.js';
import { resolveQQAccounts } from '../../src/channel/channel-accounts.js';

export default function (api: ExtensionAPI): void {
  const config = api.getConfig();
  const logger = api.getLogger();

  // Always register QR config routes (even if disabled/unconfigured)
  const server = api.getService<FastifyInstance>('server');
  const sessionStore = api.getService<QrSessionStore>('qrSessionStore');
  if (server && sessionStore) {
    registerQqQrRoutes(server, sessionStore, logger);
  }

  // Resolve shared services
  const agentService = api.getService<AgentService>('agentService');
  if (!agentService) {
    logger.error('AgentService not found — channel-qq requires it');
    return;
  }

  const commandDeps = api.getService<CommandDeps>('commandDeps');

  const accounts = resolveQQAccounts(config.qq).filter(
    (account) => account.enabled && account.config.appId && account.config.clientSecret,
  );
  if (accounts.length === 0) {
    logger.info('QQ channel not enabled or missing appId/clientSecret, skipping channel-qq');
    return;
  }

  // -----------------------------------------------------------------------
  // QQ Bot API v2 core components (one gateway/credential set per account)
  // -----------------------------------------------------------------------

  for (const account of accounts) {
    const qqConfig: QQConfig = resolveQQConfig(account.config);
    const accountKey = account.key;
    const auth = new QQAuth(qqConfig.appId, qqConfig.clientSecret, qqConfig.sandbox, logger);

    // Inbox label ("OMA · QQ") follows the platform, not config: the bot is
    // renamed on the QQ 机器人平台, which no config file tracks.
    api.getService<BotIdentityRegistry>('botIdentity')?.register(accountKey, async () => {
      const self = await auth.getBotIdentity();
      return self?.username || null;
    });
    const gateway = new QQGateway(auth, logger);

    /**
     * chatId → QQ destination. The channel prefixes the id with the endpoint it
     * belongs to (`u:<openid>` / `g:<group_openid>`), which is the one thing a
     * delivery needs to know to address it.
     */
    const qqTarget = (chatId: string): QQTarget => {
      if (chatId.startsWith('g:')) return { groupOpenid: chatId.slice(2) };
      if (chatId.startsWith('group:')) return { groupOpenid: chatId.slice('group:'.length) };
      if (chatId.startsWith('u:')) return { openid: chatId.slice(2) };
      if (chatId.startsWith('c2c:')) return { openid: chatId.slice('c2c:'.length) };
      return { openid: chatId };
    };

    // Register QQ cron delivery client
    const cronRegistry = api.getService<CronDeliveryRegistry>('cronDeliveryRegistry');
    if (cronRegistry) {
      cronRegistry.register(accountKey, {
        async deliver({ chatId, text, modelLabel, agentName, footer: footerConfig }) {
          const parts: string[] = [];
          if (footerConfig.showAgentName && agentName) parts.push(agentName);
          if (footerConfig.showModel && modelLabel) parts.push(modelLabel);
          parts.push(new Date().toLocaleString('zh-CN'));
          const footer = `\n\n${parts.join(' · ')}`;
          await sendChunkedText(gateway, text + footer, qqTarget(chatId), qqConfig.textLimit, {
            warn: (msg, err) => logger.warn({ err, chatId }, msg),
          });
        },
        // Plain-text one-liner without the result/footer chrome (system notice).
        async deliverNotice({ chatId, text }) {
          await sendChunkedText(gateway, text, qqTarget(chatId), qqConfig.textLimit, {
            warn: (msg, err) => logger.warn({ err, chatId }, msg),
          });
        },
        /**
         * Job progress/completion (MyDocs/BOT_FEATURE_PLAN.md §8).
         *
         * `passive` carries the id of the message that opened the 5-minute window,
         * so a job that finishes quickly reports without spending the bot's daily
         * quota. Once the window has closed the bot layer sends only the completion
         * summary (as a proactive message) — the mode arrives already decided, so
         * this client never counts anything.
         */
        async deliverJobUpdate({ chatId, text, mode, triggerMsgId }) {
          const target = qqTarget(chatId);
          if (mode === 'passive' && triggerMsgId) target.replyToMessageId = triggerMsgId;
          // Rejects when nothing was sent, so the core queues the final result
          // instead of treating a quota/permission failure as delivered.
          await sendJobUpdateText(gateway, text, target, qqConfig.textLimit, {
            warn: (msg, err) => logger.warn({ err, chatId }, msg),
          });
        },
      });
      logger.info({ accountKey }, 'QQ cron delivery client registered');
    }

    // -----------------------------------------------------------------------
    // ChannelAdapter
    // -----------------------------------------------------------------------

    const adapter: ChannelAdapter = {
      id: accountKey,

      async start(): Promise<void> {
        logger.info(
          { appId: qqConfig.appId, sandbox: qqConfig.sandbox, accountKey },
          'QQ channel starting',
        );

        // Register UserQuestionSender so ask_user_question tool works in QQ
        const senderRegistry = api.getService<Map<string, UserQuestionSender>>(
          'userQuestionSenderRegistry',
        );
        if (senderRegistry) {
          senderRegistry.set(accountKey, createQQUserQuestionSender({ gateway }));
          logger.info({ accountKey }, 'QQ UserQuestionSender registered');
        }

        // Build a fallback CommandDeps if the DI container did not provide one
        const deps: CommandDeps | undefined =
          commandDeps ??
          ({
            agentService,
            skillRegistry: undefined,
            cronService: undefined,
            feishuClient: undefined,
            agentManager: undefined,
            extensionManager: undefined,
          } as CommandDeps);

        // v5 P2: Build STT transcriber for QQ audio attachments
        let sttTranscriber: ((path: string, lang?: string) => Promise<string>) | undefined;
        const appConfig = api.getConfig();
        const sttCfg = appConfig.multimodal?.stt;
        if (sttCfg?.enabled && sttCfg.providers?.length) {
          const { createSTTProviders, transcribeWithFallback } =
            await import('../../src/media-providers/stt/factory.js');
          const sttProviders = createSTTProviders(sttCfg.providers);
          if (sttProviders.length > 0) {
            sttTranscriber = async (audioPath: string, language?: string) => {
              const result = await transcribeWithFallback(sttProviders, {
                audioPath,
                language: language ?? sttCfg.language ?? 'auto',
              });
              return result.text;
            };
          }
        }
        const sttHandlerConfig = sttCfg
          ? {
              enabled: sttCfg.enabled ?? false,
              autoTranscribe: sttCfg.autoTranscribe ?? true,
              language: sttCfg.language ?? 'auto',
            }
          : undefined;

        // Wire gateway events into the agent pipeline BEFORE connecting
        setupMessageHandlers(
          gateway,
          qqConfig,
          agentService,
          deps,
          logger,
          api,
          sttTranscriber,
          sttHandlerConfig,
          accountKey,
        );

        // Connect to the QQ Bot API v2 gateway
        await gateway.connect();
        logger.info({ appId: qqConfig.appId, accountKey }, 'QQ Bot API v2 gateway connected');
      },

      async stop(): Promise<void> {
        await gateway.close();
        logger.info({ accountKey }, 'QQ gateway disconnected');
      },

      onReceive(_handler: (ctx: ChannelContext) => Promise<void>): void {
        // Messages are handled directly via gateway.onEvent in start().
        // This method exists to satisfy the ChannelAdapter interface.
      },

      async sendReply(ctx: ChannelContext, reply: ReplyContent): Promise<void> {
        const meta = ctx.message.replyMeta as Record<string, unknown> | undefined;
        if (!meta) {
          logger.warn('No replyMeta in ChannelContext, cannot send reply');
          return;
        }

        const target: { openid?: string; groupOpenid?: string } = {};
        if (meta.groupOpenid) {
          target.groupOpenid = meta.groupOpenid as string;
        } else if (meta.openid) {
          target.openid = meta.openid as string;
        } else {
          // Fallback: use sender ID as openid
          target.openid = ctx.message.senderId;
        }

        if (!target.openid && !target.groupOpenid) {
          logger.warn({ replyMeta: meta }, 'Cannot determine target for QQ reply');
          return;
        }

        try {
          await sendReply(gateway, reply, target, qqConfig);
        } catch (err) {
          logger.error({ err: (err as Error).message }, 'QQ sendReply failed');
        }
      },
    };

    api.registerChannel(adapter);
  }
  logger.info({ accounts: accounts.map((a) => a.key) }, 'channel-qq registered');
}
