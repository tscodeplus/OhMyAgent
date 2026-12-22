/**
 * channel-wechat extension entry point.
 *
 * Registers one ChannelAdapter per configured WeChat account. Legacy configs
 * (`channels.wechat.botToken` etc.) are treated as the implicit `default`
 * account (channel key `wechat`); `channels.wechat.accounts[]` entries get
 * `<id>` keys (`wechat:<id>`) with isolated pollers, cursor dirs, token caches
 * and sessions.
 *
 * Supports two modes per account:
 * 1. **Auto-start** — a `botToken` is present; the poller starts on `start()`.
 * 2. **QR login** — REST endpoints on the Fastify server generate a QR, poll it
 *    and activate the token into the selected account.
 */

import type { ExtensionAPI } from '../../src/extensions/types.js';
import type { CommandDeps } from '../../src/commands/command-handler.js';
import type { ChannelAdapter, ChannelContext, ReplyContent } from '../../src/channel/types.js';
import type { AgentService } from '../../src/agent/agent-service.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import type { CronDeliveryRegistry } from '../../src/cron/delivery-registry.js';
import { resolveWechatConfig } from './wechat-config.js';
import type { WechatConfig } from './wechat-types.js';
import { WechatPoller } from './wechat-poller.js';
import { setupMessageHandlers, getTokenForCron } from './message-handler.js';
import { getQrcode, pollQrcodeStatus } from './wechat-auth.js';
import { sendReply as sendWechatReply } from './send-message.js';
import { sendChunkedText } from './wechat-sender.js';
import { notifyStop } from './wechat-api.js';
import { i18n } from '../../src/i18n/index.js';
import { DEFAULT_ACCOUNT_ID, resolveWechatAccounts } from '../../src/channel/channel-accounts.js';
import {
  applyConfigObject,
  mutateConfigYaml,
  readConfigObject,
} from '../../src/app/webui/yaml-mutation.js';
import { resetConfig } from '../../src/app/config.js';

interface WechatAccountState {
  id: string;
  key: string;
  name: string;
  enabled: boolean;
  /** True when this account came from the legacy flat section. */
  legacy: boolean;
  config: WechatConfig;
  poller: WechatPoller | null;
  started: boolean;
  pendingStart: Promise<void> | null;
  /** Serialises activations for this account (concurrent QR confirms). */
  activationChain: Promise<void>;
}

export default function (api: ExtensionAPI) {
  const config = api.getConfig();
  const logger = api.getLogger();

  const resolvedAccounts = resolveWechatAccounts(config.wechat);
  const hasAccountsArray = Array.isArray(
    (config.wechat as { accounts?: unknown } | undefined)?.accounts,
  );

  // Get shared services
  const agentService = api.getService<AgentService>('agentService');
  if (!agentService) {
    logger.error('AgentService not found — channel-wechat requires it');
    return;
  }

  const server = api.getService<FastifyInstance>('server');
  const commandDeps = api.getService<CommandDeps>('commandDeps');

  // Build a safe CommandDeps fallback when the real one is unavailable.
  const deps: CommandDeps | undefined = commandDeps ?? {
    agentService: agentService as unknown as CommandDeps['agentService'],
    skillRegistry: undefined,
    cronService: undefined,
    feishuClient: undefined,
    agentManager: undefined,
    extensionManager: undefined,
  };

  const states: WechatAccountState[] = resolvedAccounts.map((account) => ({
    id: account.id,
    key: account.key,
    name: account.name,
    enabled: account.enabled,
    legacy: !hasAccountsArray,
    config: resolveWechatConfig(account.config),
    poller: null,
    started: false,
    pendingStart: null,
    activationChain: Promise.resolve(),
  }));

  // Legacy path: ensure there is always at least one state so the QR routes
  // stay usable before any account is configured.
  if (states.length === 0 && !hasAccountsArray) {
    states.push({
      id: DEFAULT_ACCOUNT_ID,
      key: 'wechat',
      name: DEFAULT_ACCOUNT_ID,
      enabled: true,
      legacy: true,
      config: resolveWechatConfig({}),
      poller: null,
      started: false,
      pendingStart: null,
      activationChain: Promise.resolve(),
    });
  }

  async function persistActivation(state: WechatAccountState, botToken: string): Promise<void> {
    if (state.legacy) {
      try {
        const fs = await import('node:fs/promises');
        const envPath = '.env';
        let envContent = '';
        try {
          envContent = await fs.readFile(envPath, 'utf-8');
        } catch {
          logger.warn('No existing .env file to read for WeChat token update');
        }
        const newLine = `WECHAT_BOT_TOKEN=${botToken}`;
        if (envContent.includes('WECHAT_BOT_TOKEN=')) {
          envContent = envContent.replace(/WECHAT_BOT_TOKEN=.*/g, () => newLine);
        } else {
          envContent += '\n' + newLine + '\n';
        }
        await fs.writeFile(envPath, envContent, 'utf-8');
        // Keep the live process env in step so loadConfig() sees the token
        // immediately (the env watcher is asynchronous).
        process.env.WECHAT_BOT_TOKEN = botToken;
        resetConfig();
        logger.info('WeChat bot token persisted to .env');
      } catch (e) {
        logger.warn({ err: e }, 'Failed to persist WeChat token to .env');
      }
      return;
    }

    // Named account: write the token into config.yaml's accounts entry so a
    // restart keeps the QR login result without a separate WebUI save.
    try {
      await mutateConfigYaml((doc) => {
        const root = readConfigObject(doc);
        const channels = (root.channels ?? {}) as Record<string, unknown>;
        const wechat = (channels.wechat ?? {}) as Record<string, unknown>;
        const accounts = Array.isArray(wechat.accounts)
          ? (wechat.accounts as Array<Record<string, unknown>>)
          : [];
        const entry = accounts.find((a) => a.id === state.id);
        if (entry) entry.botToken = botToken;
        applyConfigObject(doc, root);
      });
      logger.info({ accountId: state.id }, 'WeChat bot token persisted to config.yaml');
    } catch (e) {
      logger.warn({ err: e, accountId: state.id }, 'Failed to persist WeChat token to config.yaml');
    }
  }

  async function restartPoller(
    state: WechatAccountState,
    botToken: string,
    source: string,
    persist: boolean,
  ): Promise<void> {
    state.config.botToken = botToken;
    if (persist) await persistActivation(state, botToken);

    if (!state.enabled) {
      logger.info(
        { accountKey: state.key, source },
        'WeChat account is disabled — token saved, poller not started',
      );
      return;
    }

    await state.pendingStart?.catch(() => {
      /* the failed start logged itself */
    });
    const old = state.poller;
    if (old) {
      try {
        old.stop();
      } catch {
        logger.warn({ accountId: state.id }, 'Failed to stop old WeChat poller during restart');
      }
      state.poller = null;
    }
    const p = await startWechatBot(
      state.config,
      agentService!,
      deps,
      logger,
      api,
      state.key,
      (info) => {
        logger.warn(
          { ...info, accountId: state.id },
          'WeChat session expired — poller stopped, re-authenticate via QR login (/wechat/login)',
        );
        state.poller = null;
        state.started = false;
      },
    );
    state.poller = p;
    state.started = true;
    logger.info({ accountId: state.id, source }, 'WeChat bot started');
  }

  function activateState(
    state: WechatAccountState,
    botToken: string,
    source: string,
  ): Promise<void> {
    const run = state.activationChain.then(
      () => restartPoller(state, botToken, source, true),
      () => restartPoller(state, botToken, source, true),
    );
    state.activationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // Register WeChat cron delivery client per account
  const cronRegistry = api.getService<CronDeliveryRegistry>('cronDeliveryRegistry');
  for (const state of states) {
    if (!cronRegistry) break;
    if (!state.enabled) continue;
    cronRegistry.register(state.key, {
      async deliver({ chatId, text, modelLabel, agentName, footer: footerConfig }) {
        if (!state.config.botToken) {
          logger.warn('Cannot deliver cron result - WeChat bot token not available');
          return;
        }
        const tokenEntry = getTokenForCron(chatId, state.key);
        if (!tokenEntry) {
          logger.warn(
            { chatId, accountKey: state.key },
            'Cannot deliver cron result - no valid WeChat context token (expired or never received)',
          );
          return;
        }
        const parts: string[] = [];
        if (footerConfig.showAgentName && agentName) parts.push(agentName);
        if (footerConfig.showModel && modelLabel) parts.push(modelLabel);
        parts.push(new Date().toLocaleString('zh-CN'));
        const footer = `\n\n${parts.join(' · ')}`;
        const sent = await sendChunkedText(
          state.config.apiBase,
          state.config.botToken,
          tokenEntry.toUserId,
          tokenEntry.token,
          text + footer,
          state.config.textLimit,
          logger,
        );
        if (sent.length === 0) {
          throw new Error('WeChat cron delivery: all chunks failed to send');
        }
      },
      async deliverJobUpdate({ chatId, text }) {
        if (!state.config.botToken) {
          throw new Error('WeChat job update: bot token not available');
        }
        const tokenEntry = getTokenForCron(chatId, state.key);
        if (!tokenEntry) {
          throw new Error(`WeChat job update: no valid context token for chat '${chatId}'`);
        }
        const sent = await sendChunkedText(
          state.config.apiBase,
          state.config.botToken,
          tokenEntry.toUserId,
          tokenEntry.token,
          text,
          state.config.textLimit,
          logger,
        );
        if (sent.length === 0) {
          throw new Error('WeChat job update: all chunks failed to send');
        }
      },
      async deliverNotice({ chatId, text }) {
        if (!state.config.botToken) {
          logger.warn('Cannot deliver notice - WeChat bot token not available');
          return;
        }
        const tokenEntry = getTokenForCron(chatId, state.key);
        if (!tokenEntry) {
          logger.warn(
            { chatId, accountKey: state.key },
            'Cannot deliver notice - no valid WeChat context token (expired or never received)',
          );
          return;
        }
        const sent = await sendChunkedText(
          state.config.apiBase,
          state.config.botToken,
          tokenEntry.toUserId,
          tokenEntry.token,
          text,
          state.config.textLimit,
          logger,
        );
        if (sent.length === 0) {
          throw new Error('WeChat notice delivery: all chunks failed to send');
        }
      },
    });
  }
  if (cronRegistry) logger.info('WeChat cron delivery client(s) registered');

  // ── QR code login REST endpoints (always registered for initial auth / re-auth) ──
  if (server) {
    registerQrRoutes(server, states, logger, agentService, deps, api, activateState);
  }

  // ── ChannelAdapters (one per account) ──
  for (const state of states) {
    const adapter: ChannelAdapter = {
      id: state.key,

      async start(): Promise<void> {
        if (!state.enabled) {
          logger.info({ accountKey: state.key }, 'WeChat account disabled, not starting');
          return;
        }
        if (state.started) {
          logger.warn({ accountKey: state.key }, 'WeChat adapter already started');
          return;
        }

        if (state.config.botToken) {
          const starting = restartPoller(state, state.config.botToken, 'config startup', false);
          state.pendingStart = starting;
          starting
            .catch((err: unknown) => {
              logger.error({ err, accountKey: state.key }, 'Failed to start WeChat bot');
            })
            .finally(() => {
              state.pendingStart = null;
            });
        } else {
          logger.info({ accountKey: state.key }, 'WeChat bot token not set — waiting for QR login');
        }
      },

      async stop(): Promise<void> {
        // Wait for an in-flight start before stopping, or a poller could land
        // after shutdown (the adapter used to leak one across a restart).
        await state.pendingStart?.catch(() => {});
        // Notify iLink that bot is stopping
        if (state.config.botToken) {
          try {
            await notifyStop(state.config.apiBase, state.config.botToken);
          } catch (err: unknown) {
            logger.warn({ err, accountKey: state.key }, 'Failed to notify stop');
          }
        }

        if (state.poller) {
          state.poller.stop();
          state.poller = null;
        }
        state.started = false;
      },

      onReceive(_handler: (ctx: ChannelContext) => Promise<void>): void {
        // Handlers are wired in startWechatBot() via setupMessageHandlers.
      },

      async sendReply(ctx: ChannelContext, reply: ReplyContent): Promise<void> {
        const contextToken = ctx.message.replyMeta?.contextToken as string | undefined;
        const toUserId = ctx.message.replyMeta?.fromUserId as string | undefined;

        if (!contextToken || !toUserId) {
          logger.warn(
            { replyMeta: ctx.message.replyMeta },
            'Cannot determine context token or user ID for WeChat reply',
          );
          return;
        }

        if (!state.config.botToken) {
          logger.warn({ accountKey: state.key }, 'WeChat bot token not available for reply');
          return;
        }

        await sendWechatReply(
          state.config.apiBase,
          state.config.botToken,
          reply,
          contextToken,
          toUserId,
          state.config,
          logger,
        );
      },
    };

    api.registerChannel(adapter);
  }

  logger.info({ accounts: states.map((s) => s.key) }, 'channel-wechat registered');
}

// ---------------------------------------------------------------------------
// QR login routes
// ---------------------------------------------------------------------------

function watchClientDisconnect(reply: FastifyReply, controller: AbortController): () => void {
  const response = reply.raw;
  const onClose = (): void => {
    if (!response.writableEnded) controller.abort();
  };
  if (response.destroyed && !response.writableEnded) controller.abort();
  response.once('close', onClose);
  return () => response.off('close', onClose);
}

function findTargetState(
  states: WechatAccountState[],
  accountRef: unknown,
): WechatAccountState | undefined {
  if (typeof accountRef === 'string' && accountRef.trim()) {
    const ref = accountRef.trim();
    return states.find((s) => s.key === ref || s.id === ref);
  }
  return states.find((s) => s.enabled) ?? states[0];
}

function registerQrRoutes(
  server: FastifyInstance,
  states: WechatAccountState[],
  logger: Logger,
  _agentService: AgentService,
  _deps: CommandDeps | undefined,
  _api: ExtensionAPI,
  activateState: (state: WechatAccountState, botToken: string, source: string) => Promise<void>,
): void {
  const activeQrPollsByIp = new Map<string, number>();
  const maxConcurrentQrPolls = 64;
  const maxQrPollsPerIp = 4;

  function acquireQrPoll(ip: string): (() => void) | undefined {
    const total = Array.from(activeQrPollsByIp.values()).reduce((sum, count) => sum + count, 0);
    const activeForIp = activeQrPollsByIp.get(ip) ?? 0;
    if (total >= maxConcurrentQrPolls || activeForIp >= maxQrPollsPerIp) return undefined;
    activeQrPollsByIp.set(ip, activeForIp + 1);
    return () => {
      const remaining = (activeQrPollsByIp.get(ip) ?? 1) - 1;
      if (remaining <= 0) activeQrPollsByIp.delete(ip);
      else activeQrPollsByIp.set(ip, remaining);
    };
  }

  // GET /wechat/login — show QR code page (browser-friendly)
  server.get('/wechat/login', async (req, reply) => {
    try {
      const query = (req.query ?? {}) as { accountId?: string };
      const state = findTargetState(states, query.accountId);
      if (!state) return reply.status(400).type('text/html').send('No WeChat account configured');
      logger.info({ accountId: state.id }, 'QR login: requesting QR code from iLink');
      const result = await getQrcode(state.config.apiBase);
      logger.info({ qrcodeId: result.qrcodeId }, 'QR login: got QR code');
      const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>WeChat Login</title>
<style>body{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;font-family:sans-serif;background:#f5f5f5}
img{max-width:300px;border:2px solid #ccc;border-radius:8px;margin:20px}
#status{margin:10px;padding:10px 20px;border-radius:4px}
.waiting{background:#fff3cd;color:#856404}
.scanned{background:#cce5ff;color:#004085}
.confirmed{background:#d4edda;color:#155724}
.expired{background:#f8d7da;color:#721c24}
.error{background:#f8d7da;color:#721c24}</style></head>
<body>
<h3>${i18n.t('wechat:qr.title')}</h3>
<img src="${result.qrcodeImageDataUrl}" alt="QR Code" id="qr">
<div id="status" class="waiting">&#x8BF7;&#x4F7F;&#x7528;&#x5FAE;&#x4FE1;&#x626B;&#x7801;</div>
<script>
const statusEl = document.getElementById('status');
var labels = ${JSON.stringify({
        waiting: i18n.t('wechat:qr.waiting'),
        scanned: i18n.t('wechat:qr.scanned'),
        confirmed: i18n.t('wechat:qr.confirmed'),
        expired: i18n.t('wechat:qr.expired'),
        error: i18n.t('wechat:qr.error'),
      })};
function poll() {
  fetch('/wechat/login/poll', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({qrcodeId:'${result.qrcodeId}', accountId: ${JSON.stringify(state.id)}}) })
    .then(r => r.json())
    .then(data => {
      statusEl.className = data.status || 'waiting';
      statusEl.textContent = labels[data.status] || data.status;
      if (data.status === 'confirmed') {
        statusEl.textContent = ${JSON.stringify(i18n.t('wechat:qr.started'))};
      } else if (data.status !== 'expired') {
        setTimeout(poll, 2000);
      }
    })
    .catch(() => setTimeout(poll, 3000));
}
setTimeout(poll, 1000);
</script></body></html>`;
      return reply.type('text/html').send(html);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed to get WeChat QR code');
      return reply.status(500).type('text/html').send(`<h3>Error</h3><p>${message}</p>`);
    }
  });

  // POST /wechat/login — request a new QR code (API)
  server.post('/wechat/login', async (req, reply) => {
    try {
      const state = findTargetState(states, (req.body as { accountId?: string })?.accountId);
      if (!state)
        return reply.status(400).send({ ok: false, error: 'No WeChat account configured' });
      const result = await getQrcode(state.config.apiBase);
      return reply.send({ ok: true, ...result });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed to get WeChat QR code');
      return reply.status(500).send({ ok: false, error: message });
    }
  });

  // POST /wechat/login/poll — long-poll QR scan status
  server.post('/wechat/login/poll', async (req, reply) => {
    try {
      const body = req.body as { qrcodeId?: string; accountId?: string };
      if (!body.qrcodeId) {
        return reply.status(400).send({ ok: false, error: 'qrcodeId required' });
      }
      const state = findTargetState(states, body.accountId);
      if (!state) return reply.status(400).send({ ok: false, error: 'Unknown account' });

      const releasePoll = acquireQrPoll(req.ip || 'unknown');
      if (!releasePoll) {
        return reply.status(429).send({ ok: false, error: 'Too many QR status polls' });
      }
      logger.info({ qrcodeId: body.qrcodeId, accountId: state.id }, 'QR poll: starting');

      const controller = new AbortController();
      const removeDisconnectListener = watchClientDisconnect(reply, controller);
      try {
        const result = await pollQrcodeStatus(
          state.config.apiBase,
          body.qrcodeId,
          controller.signal,
        );
        logger.info({ status: result.status, accountId: state.id }, 'QR poll: result');
        if (result.status === 'confirmed' && result.botToken) {
          // Activate server-side; never return the bot token to poll callers.
          await activateState(state, result.botToken, 'QR login confirmed');
          return reply.send({ ok: true, status: 'confirmed' });
        }
        return reply.send(result);
      } finally {
        removeDisconnectListener();
        releasePoll();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed to poll WeChat QR status');
      return reply.status(500).send({ ok: false, error: message });
    }
  });

  // POST /wechat/login/start — store bot token and start the bot
  server.post('/wechat/login/start', async (req, reply) => {
    try {
      const body = req.body as { botToken?: string; accountId?: string };
      if (!body.botToken) {
        return reply.status(400).send({ ok: false, error: 'botToken required' });
      }
      const state = findTargetState(states, body.accountId);
      if (!state) return reply.status(400).send({ ok: false, error: 'Unknown account' });

      await activateState(state, body.botToken, 'login/start');

      return reply.send({ ok: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed to start WeChat bot from QR login');
      return reply.status(500).send({ ok: false, error: message });
    }
  });

  // POST /api/channels/wechat/qr — API-friendly wrapper for QR code generation
  server.post('/api/channels/wechat/qr', async (req, reply) => {
    try {
      const state = findTargetState(states, (req.body as { accountId?: string })?.accountId);
      if (!state)
        return reply.status(400).send({ ok: false, error: 'No WeChat account configured' });
      const result = await getQrcode(state.config.apiBase);
      return reply.send({
        ok: true,
        sessionId: result.qrcodeId,
        qrcodeImageDataUrl: result.qrcodeImageDataUrl,
        instructions: 'Use WeChat to scan the QR code and confirm the login on your device.',
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed to get WeChat QR code via API');
      return reply.status(500).send({ ok: false, error: message });
    }
  });

  // POST /api/channels/wechat/qr/poll — API-friendly wrapper for QR status polling
  server.post('/api/channels/wechat/qr/poll', async (req, reply) => {
    try {
      const body = req.body as { sessionId?: string; accountId?: string };
      if (!body.sessionId) {
        return reply.status(400).send({ error: 'sessionId required' });
      }
      const state = findTargetState(states, body.accountId);
      if (!state) return reply.status(400).send({ error: 'Unknown account' });
      const releasePoll = acquireQrPoll(req.ip || 'unknown');
      if (!releasePoll) {
        return reply.status(429).send({ ok: false, error: 'Too many QR status polls' });
      }
      const controller = new AbortController();
      const removeDisconnectListener = watchClientDisconnect(reply, controller);
      try {
        const result = await pollQrcodeStatus(
          state.config.apiBase,
          body.sessionId,
          controller.signal,
        );
        return reply.send(result);
      } finally {
        removeDisconnectListener();
        releasePoll();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed to poll WeChat QR status via API');
      return reply.status(500).send({ error: message });
    }
  });

  // POST /api/channels/wechat/qr/start — API-friendly wrapper for bot activation
  server.post('/api/channels/wechat/qr/start', async (req, reply) => {
    try {
      const body = req.body as { botToken?: string; accountId?: string };
      if (!body.botToken) {
        return reply.status(400).send({ ok: false, error: 'botToken required' });
      }
      const state = findTargetState(states, body.accountId);
      if (!state) return reply.status(400).send({ ok: false, error: 'Unknown account' });

      await activateState(state, body.botToken, 'api/channels/wechat/qr/start');

      return reply.send({ ok: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed to start WeChat bot from API');
      return reply.status(500).send({ ok: false, error: message });
    }
  });

  logger.info('WeChat QR login routes registered at /wechat/login*');
}

// ---------------------------------------------------------------------------
// Bot startup
// ---------------------------------------------------------------------------

/**
 * Create a WechatPoller, wire message handlers, and start polling.
 */
async function startWechatBot(
  config: WechatConfig,
  agentService: AgentService,
  deps: CommandDeps | undefined,
  logger: Logger,
  api: ExtensionAPI,
  accountKey: string,
  onSessionExpired?: (info: { errcode: number; errmsg?: string }) => void,
): Promise<WechatPoller> {
  if (!config.botToken) {
    throw new Error('Cannot start WeChat bot without a bot token');
  }

  const poller = new WechatPoller(
    config.apiBase,
    config.botToken,
    config.cursorDir,
    logger,
    onSessionExpired,
  );

  // v5 P2: Build STT transcriber for WeChat voice messages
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

  // Wire message handlers (starts polling in background)
  setupMessageHandlers(
    poller,
    { apiBase: config.apiBase, botToken: config.botToken },
    config,
    agentService,
    deps,
    logger,
    api,
    sttTranscriber,
    sttHandlerConfig,
    accountKey,
  );

  logger.info({ accountKey }, 'WeChat bot started');
  return poller;
}
