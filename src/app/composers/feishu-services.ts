/**
 * Feishu Message Services Composer
 *
 * Extracted from bootstrap.ts (Phase 9d). Creates STT transcriber,
 * CommandDeps, MessageHandler, and registers Feishu event routing.
 */

import { createSTTProviders, transcribeWithFallback } from '../../media-providers/stt/factory.js';
import { MessageHandler } from '../../../extensions/channel-feishu/message-handler.js';
import { fixFeishuMarkdown } from '../../../extensions/channel-feishu/render/markdown-sanitizer.js';
import { buildSimpleMarkdownCard } from '../../../extensions/channel-feishu/render/cardkit-builder.js';
import { configManager } from '../config-manager.js';
import { isSenderAllowed } from '../../shared/access-control.js';
import { allowedUsersForChannel, baseChannel } from '../../channel/channel-accounts.js';
import type { AppConfig } from '../types.js';
import type { CommandDeps } from '../../commands/command-handler.js';
import type { AgentService } from '../../agent/agent-service.js';
import type { SkillRegistry } from '../../skills/skill-registry.js';
import type { CronService } from '../../cron/service.js';
import type { FeishuClient } from '../../../extensions/channel-feishu/feishu-client.js';
import type { AgentManager } from '../../agent/agent-manager.js';
import type { ExtensionManager } from '../../extensions/extension-manager.js';
import type { ChatQueue } from '../../channel/chat-queue.js';
import type { ConversationSessions } from '../../memory/conversation-sessions.js';
import type { NotesService } from '../../notes/service-contract.js';
import type { Logger } from 'pino';

export interface FeishuServicesResult {
  messageHandler: MessageHandler;
}

/** Operator shape the admin check receives (subset of CommandOperator). */
interface AdminOperator {
  senderId?: string;
  chatType?: string;
  channel?: string;
}

/**
 * Channel-aware admin check for privileged slash commands (e.g. /permission).
 *
 * The CommandDeps instance is shared across all channels, so the check must
 * resolve the operator's own channel instead of always consulting the Feishu
 * config. Rules per channel:
 * - allowedUsers configured → only whitelisted senders are admins
 * - no whitelist → single/private chat counts as the operator's own channel
 *   (admin); group chats cannot run privileged commands
 *   (Feishu 'p2p', Telegram private (anything but group/supergroup), WeChat
 *   is inherently 1:1, QQ 'c2c')
 */
export function createChannelIsAdmin(config: AppConfig) {
  return (operator: AdminOperator): boolean => {
    const rawChannel = operator.channel ?? 'feishu';
    const channel = baseChannel(rawChannel);
    const allowedUsers = allowedUsersForChannel(config, rawChannel);
    if (allowedUsers.length > 0) {
      return isSenderAllowed(allowedUsers, operator.senderId);
    }
    switch (channel) {
      case 'telegram':
        return operator.chatType !== 'group' && operator.chatType !== 'supergroup';
      case 'qq':
        return operator.chatType !== 'group';
      case 'wechat':
        return true; // personal WeChat bot — every conversation is 1:1
      default: // feishu
        return operator.chatType === 'p2p';
    }
  };
}

/**
 * Build the slash-command dependency bag shared by EVERY channel.
 *
 * It used to be assembled inside createFeishuServices, which meant the other
 * channels only had a CommandDeps because the Feishu composer happened to run.
 * That made "Feishu disabled" and "slash commands work" impossible to combine,
 * and it forced an absent Feishu client to be faked as present.
 * `feishuClient` is optional here because CommandDeps already treats it that way
 * (only Feishu-specific commands use it).
 */
export function createCommandDeps(options: {
  config: AppConfig;
  logger: Logger;
  agentService: AgentService;
  skillRegistry: SkillRegistry;
  cronService: CronService;
  feishuClient?: FeishuClient;
  agentManager: AgentManager;
  extensionManager: ExtensionManager;
  servicesMap: Map<string, unknown>;
  /** Absent when `notes.enabled` is false. */
  notesService?: NotesService;
}): CommandDeps {
  const {
    config,
    logger,
    agentService,
    skillRegistry,
    cronService,
    feishuClient,
    agentManager,
    extensionManager,
    servicesMap,
    notesService,
  } = options;

  // Config path for slash commands that modify config (e.g. /permission)
  const configPath = process.env.CONFIG_FILE || './config.yaml';

  // Chat-slot → transcript bookkeeping, registered by createChannelServices.
  const conversations = servicesMap.get('conversations') as ConversationSessions | undefined;

  return {
    agentService,
    conversations,
    skillRegistry: {
      getSkills: () => skillRegistry.getSkills(),
      reload: async () => {
        await skillRegistry.load('./skills', logger);
        return skillRegistry.getSkills().length;
      },
    },
    cronService,
    feishuClient,
    agentManager,
    extensionManager,
    configPath,
    triggerConfigReload: () => {
      configManager
        .reloadFromFile()
        .catch((err) => logger.error({ err }, 'Config reload via /permission failed'));
    },
    isAdmin: createChannelIsAdmin(config),
    // `/note` is the same capture the WebUI's floating ball calls; only the trigger
    // differs, and the review gate is identical (everything still lands `draft`).
    notes: notesService,
  };
}

export function createFeishuServices(options: {
  config: AppConfig;
  logger: Logger;
  agentService: AgentService;
  feishuClient: FeishuClient;
  chatQueue: ChatQueue;
  servicesMap: Map<string, unknown>;
  /** Built by createCommandDeps() regardless of whether Feishu is enabled. */
  commandDeps: CommandDeps;
  /** Per-account routing key + credentials when the channel has multiple apps. */
  account?: {
    key: string;
    appId: string;
    allowedUsers: string[];
  };
}): FeishuServicesResult {
  const { config, logger, agentService, feishuClient, chatQueue, servicesMap, commandDeps } =
    options;
  const accountKey = options.account?.key ?? 'feishu';
  const botAppId = options.account?.appId ?? config.feishu.appId;
  const allowedUsers = options.account?.allowedUsers ?? config.feishu.allowedUsers;

  // STT transcriber — lazy init on first audio message
  const sttCfg = config.multimodal?.stt;
  const getSttTranscriber = (): ((path: string, lang?: string) => Promise<string>) | undefined => {
    if (!sttCfg?.enabled || !sttCfg.providers?.length) return undefined;
    const sttProviders = createSTTProviders(sttCfg.providers);
    if (sttProviders.length === 0) return undefined;
    return async (audioPath: string, language?: string) => {
      const result = await transcribeWithFallback(sttProviders, {
        audioPath,
        language: language ?? sttCfg.language ?? 'auto',
      });
      return result.text;
    };
  };

  // Chat-slot → transcript bookkeeping, registered by createChannelServices.
  const conversations = servicesMap.get('conversations') as ConversationSessions | undefined;

  const sendTextReply = async (chatId: string, text: string) => {
    // Send as an interactive card so **bold**, *italic*, ~~strikethrough~~
    // are rendered via lark_md. ZWSP insertion fixes CJK-adjacent marker issues.
    const card = buildSimpleMarkdownCard(fixFeishuMarkdown(text));
    await feishuClient.sendMessage({
      receive_id: chatId,
      receive_id_type: 'chat_id',
      msg_type: 'interactive',
      content: JSON.stringify(card),
    });
  };

  const messageHandler = new MessageHandler({
    agentService,
    conversations,
    chatQueue,
    mediaDownloader: feishuClient,
    feishuClient,
    mediaAllowedRoots:
      config.tools.fileRead.allowedRoots.length > 0
        ? config.tools.fileRead.allowedRoots
        : undefined,
    mediaDeniedPatterns:
      config.tools.fileRead.deniedPatterns.length > 0
        ? config.tools.fileRead.deniedPatterns
        : undefined,
    logger,
    // Per-account clone so Feishu-specific commands (e.g. `/cron test`) send
    // through the same app that received the message.
    commandDeps: { ...commandDeps, feishuClient },
    sendTextReply,
    addReaction: async (messageId: string, type: string) => {
      return feishuClient.addReaction(messageId, type);
    },
    removeReaction: async (messageId: string, reactionId: string) => {
      await feishuClient.removeReaction(messageId, reactionId);
    },
    getSttTranscriber,
    sttConfig: sttCfg
      ? {
          enabled: sttCfg.enabled ?? false,
          autoTranscribe: sttCfg.autoTranscribe ?? true,
          language: sttCfg.language ?? 'zh',
        }
      : undefined,
    botAppId,
    allowedUsers,
    channelKey: accountKey,
  });

  return { messageHandler };
}
