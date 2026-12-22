import type { ExtensionAPI } from '../../src/extensions/types.js';
import type { ChannelAdapter } from '../../src/channel/types.js';
import type { BotIdentityRegistry } from '../../src/channel/bot-identity.js';
import type { FeishuClient } from './feishu-client.js';
import type { FastifyInstance } from 'fastify';
import { registerFeishuQrRoutes } from './feishu-qr.js';
import { fixFeishuMarkdown } from './render/markdown-sanitizer.js';
import { buildSimpleMarkdownCard } from './render/cardkit-builder.js';
import { resolveFeishuAccounts } from '../../src/channel/channel-accounts.js';

export default function (api: ExtensionAPI) {
  const config = api.getConfig();
  const logger = api.getLogger();

  // Always register QR config routes (even if disabled/unconfigured)
  const server = api.getService<FastifyInstance>('server');
  if (server) {
    registerFeishuQrRoutes(server, logger);
  }

  if (!config.feishu.enabled) {
    logger.info('Feishu channel disabled in config, skipping channel-feishu');
    return;
  }

  // Use shared components from bootstrap (not creating duplicates)
  const feishuClient = api.getService<FeishuClient>('feishuClient');
  const feishuClients = api.getService<Map<string, FeishuClient>>('feishuClients');
  const accounts = resolveFeishuAccounts(config.feishu).filter((account) => {
    if (!account.enabled || !account.config.appId || !account.config.appSecret) return false;
    return !!(
      feishuClients?.get(account.key) ?? (account.key === 'feishu' ? feishuClient : undefined)
    );
  });
  if (accounts.length === 0 || !feishuClient) {
    logger.warn('Feishu appId/appSecret not configured, skipping channel-feishu');
    return;
  }

  // Inbox labels ("小书 · 飞书"), one resolver per account, read from the
  // platform rather than config.yaml.
  const identity = api.getService<BotIdentityRegistry>('botIdentity');
  for (const account of accounts) {
    const client =
      feishuClients?.get(account.key) ?? (account.key === 'feishu' ? feishuClient : undefined);
    if (!client) continue;
    identity?.register(account.key, async () => client.getBotName());
  }

  const adapter: ChannelAdapter = {
    id: 'feishu',
    start: async () => {
      logger.info('channel-feishu started');
    },
    stop: async () => {
      logger.info('channel-feishu stopped');
    },
    onReceive: (_handler) => {
      // The actual event routing is set up in bootstrap.ts via feishuRouter.on()
      // which directly calls commandHandler / messageHandler / agentService.
      // This onReceive provides a hook for ChannelManager's alternative path.
      // Nothing to wire here since bootstrap handles the routing.
    },
    sendReply: async (ctx, reply) => {
      if (reply.text) {
        const card = buildSimpleMarkdownCard(fixFeishuMarkdown(reply.text));
        await feishuClient.sendMessage({
          receive_id: ctx.message.replyMeta?.chatId as string,
          receive_id_type: 'chat_id',
          msg_type: 'interactive',
          content: JSON.stringify(card),
        });
      }
    },
  };

  api.registerChannel(adapter);
}
