/**
 * Channel Status API Routes
 */

import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../types.js';
import {
  resolveFeishuAccounts,
  resolveQQAccounts,
  resolveTelegramAccounts,
  resolveWechatAccounts,
} from '../../channel/channel-accounts.js';

interface ChannelRouteConfig {
  getConfig: () => AppConfig;
}

export function registerChannelRoutes(app: FastifyInstance, cfg: ChannelRouteConfig): void {
  app.get('/api/channels/status', async (_request, reply) => {
    const config = cfg.getConfig();

    const channels: Array<{
      name: string;
      key: string;
      status: 'running' | 'stopped';
      mode: string;
    }> = [];

    const labelFor = (base: string, key: string, name: string, defaultName: string): string =>
      key === base || name === 'default' ? defaultName : `${defaultName} · ${name}`;

    for (const account of resolveFeishuAccounts(config.feishu)) {
      channels.push({
        name: labelFor('feishu', account.key, account.name, 'Feishu'),
        key: account.key,
        status:
          account.enabled && account.config.appId && account.config.appSecret
            ? 'running'
            : 'stopped',
        mode: account.config.wsEnabled ? 'WebSocket' : 'Webhook',
      });
    }
    for (const account of resolveTelegramAccounts(config.telegram)) {
      channels.push({
        name: labelFor('telegram', account.key, account.name, 'Telegram'),
        key: account.key,
        status: account.enabled && account.config.botToken ? 'running' : 'stopped',
        mode: account.config.mode || 'polling',
      });
    }
    for (const account of resolveWechatAccounts(config.wechat)) {
      channels.push({
        name: labelFor('wechat', account.key, account.name, 'WeChat'),
        key: account.key,
        status: account.enabled && account.config.botToken ? 'running' : 'stopped',
        mode: 'API',
      });
    }
    for (const account of resolveQQAccounts(config.qq)) {
      channels.push({
        name: labelFor('qq', account.key, account.name, 'QQ'),
        key: account.key,
        status:
          account.enabled && account.config.appId && account.config.clientSecret
            ? 'running'
            : 'stopped',
        mode: 'API',
      });
    }

    return reply.send({ channels });
  });

  app.post('/api/channels/:name/restart', async (request, reply) => {
    const { name } = request.params as { name: string };
    // This is a placeholder — full channel restart would need to wire into ChannelManager
    return reply.send({
      ok: true,
      message: `Channel ${name} restart requested (hot reload may apply)`,
    });
  });
}
