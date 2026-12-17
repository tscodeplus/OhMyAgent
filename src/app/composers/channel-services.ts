import path from 'node:path';
import type { AppConfig, AppServices, FooterConfig } from '../types.js';
import type { openDatabase } from '../../memory/db.js';
import { i18n } from '../../i18n/index.js';
import { FeishuClient } from '../../../extensions/channel-feishu/feishu-client.js';
import { CommandRegistry } from '../../commands/command-registry.js';
import { ChannelManager } from '../../channel/channel-manager.js';
import { ExtensionLoader } from '../../extensions/extension-loader.js';
import { ExtensionManager } from '../../extensions/extension-manager.js';
import { createExtensionAPI } from '../../extensions/extension-api.js';
import { CronDeliveryRegistry, type CronDeliveryClient } from '../../cron/delivery-registry.js';
import { AgentManager } from '../../agent/agent-manager.js';
import { setDefaultAgentId } from '../../agent/agent-context.js';
import { configEventBus } from '../config-event-bus.js';
import { ConversationSessions } from '../../memory/conversation-sessions.js';
import { BotIdentityRegistry } from '../../channel/bot-identity.js';
import type { MemoryServices } from './memory-services.js';
import type { ToolServices } from './tool-services.js';

export interface ChannelServices {
  /** Undefined when the Feishu channel is disabled or has no credentials. */
  feishuClient: FeishuClient | undefined;
  commandRegistry: CommandRegistry;
  channelManager: ChannelManager;
  extensionManager: ExtensionManager;
  servicesMap: Map<string, unknown>;
  apiDeps: {
    toolRegistry: ToolServices['toolRegistry'];
    toolPlatformRegistry: ToolServices['toolPlatformRegistry'];
    commandRegistry: CommandRegistry;
    /**
     * Late-bound accessor. ExtensionManager is constructed WITH the API, so it
     * cannot exist when the API is created; a getter keeps both sides typed
     * instead of casting `undefined as any` through the cycle.
     */
    getExtensionManager: () => ExtensionManager;
    hooks: import('../../extensions/types.js').ExtensionHooks[];
    config: AppConfig;
    logger: AppServices['logger'];
    services: Map<string, unknown>;
  };
  cronDeliveryRegistry: CronDeliveryRegistry;
  agentManager: AgentManager;
  botIdentity: BotIdentityRegistry;
}

/**
 * The interactive card a job's updates live in: a header that colours the
 * outcome, and the formatted update as its markdown body.
 *
 * The body is the same text every text-only channel receives - the card only
 * changes how Feishu renders it, not what it says.
 */
function jobCard(input: {
  jobId: string;
  text: string;
  phase: 'progress' | 'final';
  status?: string;
}): Record<string, unknown> {
  const template =
    input.phase !== 'final'
      ? 'wathet'
      : input.status === 'success'
        ? 'green'
        : input.status === 'cancelled' || input.status === 'orphaned'
          ? 'grey'
          : 'red';
  return {
    schema: '2.0',
    config: { streaming_mode: false },
    header: {
      title: { tag: 'plain_text', content: `${i18n.t('bots:card.jobTitle')} ${input.jobId}` },
      template,
    },
    body: { elements: [{ tag: 'markdown', content: input.text }] },
  };
}

function buildCronFooter(
  modelLabel: string,
  agentName: string | undefined,
  footerConfig: FooterConfig,
): string {
  const parts: string[] = [];
  if (footerConfig.showAgentName && agentName) parts.push(agentName);
  if (footerConfig.showModel && modelLabel) parts.push(modelLabel);
  parts.push(new Date().toLocaleString('zh-CN'));
  return parts.join(' · ');
}

export function createFeishuCronDelivery(
  feishuClient: FeishuClient,
  appFooterConfig: FooterConfig,
  logger: AppServices['logger'],
): CronDeliveryClient {
  /**
   * jobId → the one message this job owns (§18: Feishu can edit a message).
   * Progress, milestones and the result all rewrite it in place instead of
   * growing the chat; the entry is dropped once the job's result is out.
   */
  const jobMessages = new Map<string, string>();

  const sendText = async (chatId: string, text: string): Promise<string | undefined> => {
    const response = await feishuClient.sendMessage({
      receive_id_type: 'chat_id',
      receive_id: chatId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    });
    return response?.data?.message_id;
  };

  return {
    async deliver({ chatId, text, modelLabel, agentName, footer: footerConfig }) {
      const footerText = buildCronFooter(modelLabel, agentName, footerConfig ?? appFooterConfig);
      const cardData = {
        schema: '2.0' as const,
        config: { streaming_mode: false },
        header: {
          title: { tag: 'plain_text', content: i18n.t('tools-cron:card.title') },
          template: 'wathet' as const,
        },
        body: {
          elements: [
            { tag: 'markdown', content: text },
            { tag: 'hr' },
            { tag: 'markdown', content: footerText, text_size: 'notation' },
          ],
        },
      };
      const cardId = await feishuClient.createCard(cardData);
      await feishuClient.sendCardByCardId(chatId, cardId);
    },
    // Plain-text one-liner without the cron card/footer chrome (system notice).
    async deliverNotice({ chatId, text }) {
      await sendText(chatId, text);
    },
    /**
     * One card per job, rewritten for every later update (§18). A card, not a
     * text message: Feishu renders no markdown in `text` messages, so the
     * status line, the code-styled tail and the job id would all arrive as
     * literal punctuation - the card's markdown element renders them.
     * Feishu's message edit only accepts a message the app sent and only for so
     * long, so a failed edit (too old, recalled) falls back to a fresh card
     * instead of losing the update; the map then points at the new one.
     */
    async deliverJobUpdate({ chatId, text, jobId, phase, task }) {
      const card = jobCard({ jobId, text, phase, ...(task ? { status: task.status } : {}) });
      const messageId = jobMessages.get(jobId);
      if (messageId) {
        try {
          await feishuClient.updateMessage(messageId, 'interactive', card);
          if (phase === 'final') jobMessages.delete(jobId);
          return;
        } catch (err) {
          logger.warn(
            { err, jobId, messageId },
            '[feishu] could not edit the job message — sending a new one',
          );
          jobMessages.delete(jobId);
        }
      }
      const response = await feishuClient.sendMessage({
        receive_id_type: 'chat_id',
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      });
      const sentId = response?.data?.message_id;
      // The result is the job's last message: forgetting it here keeps the map
      // from growing for every job the process ever delivered.
      if (sentId && phase !== 'final') jobMessages.set(jobId, sentId);
    },
  };
}

export function createChannelServices(input: {
  config: AppConfig;
  logger: AppServices['logger'];
  db: ReturnType<typeof openDatabase>;
  memory: MemoryServices;
  tools: ToolServices;
  agentManagerRef: { current?: AgentManager };
}): ChannelServices {
  const { config, logger, db, memory, tools, agentManagerRef } = input;

  // Only create FeishuClient when the channel is enabled AND has credentials.
  // Creating it with empty appId/appSecret triggers lark SDK errors.
  const feishuEnabled = config.feishu.enabled && config.feishu.appId && config.feishu.appSecret;
  // Genuinely undefined when the channel is off: the type says so, so the
  // compiler lists every consumer that has to handle it.
  const feishuClient: FeishuClient | undefined = feishuEnabled
    ? new FeishuClient(
        {
          appId: config.feishu.appId,
          appSecret: config.feishu.appSecret,
          region: config.feishu.region,
        },
        logger,
      )
    : undefined;

  const commandRegistry = new CommandRegistry();
  const channelManager = new ChannelManager();
  channelManager.setLogger(logger);
  const extensionLoader = new ExtensionLoader();
  const extensionHooks: import('../../extensions/types.js').ExtensionHooks[] = [];
  const servicesMap = new Map<string, unknown>();
  servicesMap.set('db', db);
  servicesMap.set('logger', logger);
  if (feishuClient) {
    servicesMap.set('feishuClient', feishuClient);
  }
  servicesMap.set('processedMessageRepository', memory.processedMessageRepository);
  // Channels resolve "/new rotated this chat's transcript id" through this map.
  const conversations = new ConversationSessions(db);
  servicesMap.set('conversations', conversations);

  // Bot display names for the inbox labels. Channel extensions register their
  // own resolver here (each asks its platform with credentials it already has),
  // so a bot renamed in the platform console is reflected without a config edit.
  const botIdentity = new BotIdentityRegistry(logger, {
    // Next to the database: the point of persisting is that an offline restart
    // still knows what the bots are called, which an in-memory cache cannot do.
    storePath: path.join(path.dirname(config.database.path), 'bot-identity.json'),
  });
  servicesMap.set('botIdentity', botIdentity);

  const cronDeliveryRegistry = new CronDeliveryRegistry();
  servicesMap.set('cronDeliveryRegistry', cronDeliveryRegistry);
  if (feishuClient) {
    cronDeliveryRegistry.register(
      'feishu',
      createFeishuCronDelivery(feishuClient, config.footer, logger),
    );
  }

  let extensionManagerRef: ExtensionManager | undefined;
  const apiDeps = {
    toolRegistry: tools.toolRegistry,
    toolPlatformRegistry: tools.toolPlatformRegistry,
    commandRegistry,
    getExtensionManager: (): ExtensionManager => {
      if (!extensionManagerRef) {
        throw new Error('ExtensionManager was used before it was constructed');
      }
      return extensionManagerRef;
    },
    hooks: extensionHooks,
    config,
    logger,
    services: servicesMap,
  };
  const extensionAPI = createExtensionAPI(apiDeps);
  const extensionManager = new ExtensionManager(extensionLoader, extensionAPI, logger);
  extensionManagerRef = extensionManager;

  const agents = config.agents ?? [];
  logger.info({ agentCount: agents.length }, 'V2 agents loaded');

  const agentManager = new AgentManager(config, agents, tools.toolRegistry);
  agentManagerRef.current = agentManager;
  logger.info({ agentCount: agentManager.list().length }, 'V2 AgentManager initialized');
  const agentsList = agentManager.list();
  if (agentsList.length > 0) {
    setDefaultAgentId(agentsList[0]!.id);
  }

  // Reload agents on config change
  configEventBus.onReload((c) => {
    agentManager.reload(c, c.agents ?? []);
  });

  return {
    feishuClient,
    commandRegistry,
    channelManager,
    extensionManager,
    servicesMap,
    botIdentity,
    apiDeps,
    cronDeliveryRegistry,
    agentManager,
  };
}
