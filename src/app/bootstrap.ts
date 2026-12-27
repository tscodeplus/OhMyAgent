/**
 * Bootstrap — assembles all modules into a working AppServices container.
 *
 * Initialization order is dependency-driven:
 *   1. Config & logger
 *   2. Database
 *   3. Custom providers
 *   4. Embedding client
 *   5. Memory repositories + retriever/writer
 *   6. Tool registry + built-in tools
 *   7. Approval gate
 *   8. Skill registry
 *   9. Agent factory + agent service
 *  10. Feishu components
 *  11. HTTP server (and optionally WebSocket client)
 */

import { i18n, changeI18nLocale } from '../i18n/index.js';
import {
  loadConfig,
  setWatcherLogger,
  startConfigWatcher,
  startEnvWatcher,
  stopConfigWatcher,
  stopEnvWatcher,
} from './config.js';
import { createLogger, safeLogWrapper } from './logger.js';
import { teamModeStore } from '../agent/team-mode-store.js';
import { createI18nService } from '../i18n/i18n-service.js';
import { PromptManager } from '../prompt/prompt-manager.js';
import type { AppConfig, AppServices, CustomModelConfig } from './types.js';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../memory/db.js';
import { setVecLogger } from '../memory/sqlite-vec.js';
import { registerModel } from '@earendil-works/pi-ai';
import { SkillRegistry } from '../skills/skill-registry.js';
import { FeishuRouter } from '../../extensions/channel-feishu/feishu-router.js';
import { createFeishuServer } from '../../extensions/channel-feishu/feishu-server.js';
import { FeishuWSClient } from '../../extensions/channel-feishu/feishu-ws-client.js';
import { ChatQueue } from '../channel/chat-queue.js';
import { registerWebUIRoutes } from './webui-routes.js';
import { createSkillLintTool } from '../tools/builtins/skills/skill-lint-definition.js';
import { createSkillCreateTool } from '../tools/builtins/skills/skill-create-definition.js';
import { createSkillTestTool } from '../tools/builtins/skills/skill-test-definition.js';
import { SkillMetricsService } from '../skills/skill-evolution/skill-metrics.js';
import { ProposalGenerator } from '../skills/skill-evolution/proposal-generator.js';
import { getWebUIToken, webuiAuthHook } from './webui-auth.js';
import { setupWebUIMiddleware } from './webui/setup-vite.js';
import { createOnConfigChanged } from './webui/config-persist.js';
import { registerSkillFileSurfaces } from '../harness/editable-surfaces.js';
import path from 'node:path';
import { readdir } from 'node:fs/promises';

// Computer Use (provider logic extracted to composers/computer-use-services.ts)
import { normalizeComputerUseSettings } from '../computer-use/settings.js';
import { withTimeout } from '../shared/with-timeout.js';

// v4 Phase 5: Orchestrator
import { createMemoryServices } from './composers/memory-services.js';
import { createNotesServices } from './composers/notes-services.js';
import { createVoiceServices } from './composers/voice-services.js';
import { createPolicyServices } from './composers/policy-services.js';
import { createToolServices, registerV4ToolDefinitions } from './composers/tool-services.js';
import { createChannelServices } from './composers/channel-services.js';
import { createSchedulers } from './composers/scheduler-services.js';
import { createComputerUseServices } from './composers/computer-use-services.js';
import { createAgentServices } from './composers/agent-services.js';
import { createMcpServices } from './composers/mcp-services.js';
import { createBotRuntime } from './composers/bot-runtime.js';
import { startJudgeAutopilot } from './judge-autopilot.js';
import { JudgeEngine } from '../judge/engine.js';
import { JudgeLedger } from '../judge/ledger.js';
import { JudgeCircuitBreaker } from '../judge/circuit-breaker.js';
import { JudgeResolver } from '../judge/judge-resolver.js';
import { FreeJevMonitor } from '../judge/free-jev.js';
import { setJudgeEngineResolver } from '../judge/engine-lookup.js';
import { createFreeJevNoticeSender } from '../judge/hooks/free-jev-notice.js';
import { DECISION_POINT_IDS } from '../judge/decisions/registry.js';
import { createCommandDeps, createFeishuServices } from './composers/feishu-services.js';
import { SubscriptionService } from './subscription/subscription-service.js';
import { configEventBus } from './config-event-bus.js';
import { configManager } from './config-manager.js';
import { createWSCardActionHandler } from './feishu/ws-card-action-handler.js';
import { QrSessionStore } from '../channel/qr-session-store.js';

// Harness: Self-Harness optimization services
import { createHarnessServices } from '../harness/factory.js';
import type { HarnessServices } from '../harness/factory.js';

// ─── Types ───

export interface BootstrapResult {
  services: AppServices;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

/** Parameters for the rate limiter's dynamic update method (injected by feishu-server). */
export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

/** Fastify instance that has been decorated with an updateRateLimit method by feishu-server. */
export interface FastifyWithRateLimit extends FastifyInstance {
  updateRateLimit?: (config: RateLimitConfig) => void;
}

/** Type guard to check whether the Fastify server has the rate-limit plugin attached. */
function hasRateLimitPlugin(server: FastifyInstance): server is FastifyWithRateLimit {
  return typeof (server as FastifyWithRateLimit).updateRateLimit === 'function';
}

// ═══════════════════════════════════════════════════════════════
// Module-level helpers
// ═══════════════════════════════════════════════════════════════

function registerCustomProviders(config: AppConfig, logger: AppServices['logger']): void {
  if (!config.customProviders) return;
  for (const cp of config.customProviders) {
    logger.info(
      { provider: cp.provider, modelCount: cp.models.length },
      'Registering custom provider',
    );
    for (const m of cp.models) {
      registerModel(cp.provider, m.id, {
        id: m.id,
        name: m.name,
        api: m.api,
        apiKey: cp.apiKey,
        provider: cp.provider,
        baseUrl: cp.baseUrl,
        reasoning: m.reasoning ?? false,
        // Direct 7-level pass-through: expose pi-mono's full ThinkingLevel set
        // (incl. xhigh/max) for custom models without per-provider remapping —
        // the identity map just marks xhigh/max as supported so
        // clampThinkingLevel forwards the requested level verbatim. Builtin
        // models keep their curated capability maps from the model catalog.
        thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
        input: m.input ?? ['text'],
        cost: {
          input: m.cost?.input ?? 0,
          output: m.cost?.output ?? 0,
          cacheRead: m.cost?.cacheRead ?? 0,
          cacheWrite: m.cost?.cacheWrite ?? 0,
        },
        contextWindow: m.contextWindow ?? 128000,
        maxTokens: m.maxTokens ?? 16000,
        compat: withCustomProviderCacheCompat(m, cp.provider),
      } as Parameters<typeof registerModel>[2]);
    }
  }
}

function withCustomProviderCacheCompat(
  model: CustomModelConfig,
  providerName?: string,
): Record<string, unknown> | undefined {
  if (model.api === 'openai-completions') {
    const defaults: Record<string, unknown> = {
      sendSessionAffinityHeaders: true,
    };
    // xunfei (讯飞) uses standard OpenAI-compatible API but differs in a few areas:
    // - Only supports system/user/assistant/tool roles (no "developer" role)
    // - Does not support the `store: false` parameter
    // - Uses `max_tokens` instead of `max_completion_tokens`
    if (providerName === 'xunfei') {
      defaults.supportsDeveloperRole = false;
      defaults.supportsStore = false;
      defaults.maxTokensField = 'max_tokens';
    }
    return {
      ...defaults,
      ...model.compat,
    };
  }
  if (model.api === 'openai-responses') {
    return {
      sessionAffinityFormat: 'openai' as const,
      ...model.compat,
    };
  }
  return model.compat as Record<string, unknown> | undefined;
}

// ─── Bootstrap ───

/** In-flight assembly — see bootstrap(). */
let bootstrapInFlight = false;

/**
 * Assemble all application modules into a fully-wired AppServices container.
 *
 * Not re-entrant: a second concurrent call would open a second write handle on
 * the same SQLite file and register a second set of config/env watchers, and
 * the two halves then deadlock. Restart the process instead of bootstrapping
 * twice (what the desktop shell's relaunch does).
 */
export async function bootstrap(): Promise<BootstrapResult> {
  if (bootstrapInFlight) {
    throw new Error(
      'bootstrap() is already running in this process — restart the process instead of bootstrapping twice',
    );
  }
  bootstrapInFlight = true;
  try {
    return await runBootstrap();
  } finally {
    bootstrapInFlight = false;
  }
}

async function runBootstrap(): Promise<BootstrapResult> {
  // 1. Load config & logger
  let config = loadConfig();
  const logger = createLogger(config.logging.level);
  // `src/index.ts` creates (and caches) the logger before config is loaded, so
  // the level argument above is ignored on a cold start — `log_level: debug`
  // stayed inert until the first hot reload. Apply it explicitly.
  logger.level = config.logging.level;

  // v7: Initialize team mode store with global config defaults
  teamModeStore.init(config.smart_agent_team);

  // Initialize i18n service (must complete before other i18n-dependent services)
  const { fileURLToPath } = await import('node:url');
  const localesPath = fileURLToPath(new URL('../locales', import.meta.url));
  await createI18nService({
    defaultLocale: config.uiLanguage,
    localesPath,
  });
  logger.info(
    { uiLanguage: config.uiLanguage, localesPath, i18nLocale: i18n.locale },
    'i18n initialized',
  );

  // Initialize ConfigManager with two-phase hot-reload protocol.
  // Register self-contained services here; composer-level services register
  // at their construction sites via configManager.registerService() or the
  // backward-compat configEventBus.onReload().
  configManager.setLogger(logger);
  configEventBus.setLogger(logger);

  // ── Logger level ──
  configManager.registerService('logger', {
    apply: async (c) => {
      logger.level = c.logging.level;
    },
  });

  // ── Agent Team mode store ──
  configManager.registerService('teamMode', {
    apply: async (c) => {
      teamModeStore.updateConfig(c.smart_agent_team);
    },
  });

  // ── i18n locale ──
  configManager.registerService('i18n', {
    apply: async (c) => {
      if (c.uiLanguage && c.uiLanguage !== i18n.locale) {
        await changeI18nLocale(c.uiLanguage);
      }
    },
  });

  // ── Harness: Self-Harness optimization services ──
  let harnessServices: HarnessServices | undefined;
  if (config.harness && config.harness.interactive?.enabled !== false) {
    try {
      const created = createHarnessServices(config.harness!);
      if (!created) throw new Error('harness disabled by config');
      harnessServices = created;

      // Register the editable surfaces backed by skill files — this is the
      // allow-list of everything the harness may propose changes to. Any
      // surface not registered here is off-limits to SkillEditor.
      try {
        const skillsDir = path.resolve(process.cwd(), 'skills');
        const entries = await readdir(skillsDir, { withFileTypes: true });
        let registered = 0;
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          registered += await registerSkillFileSurfaces(
            created.surfaceProvider,
            entry.name,
            path.join(skillsDir, entry.name, 'SKILL.md'),
          );
        }
        if (registered > 0) {
          logger.info({ registered }, 'Harness skill surfaces registered');
        } else {
          logger.warn('No harness skill surfaces registered — check the skills/ directory');
        }
      } catch (err) {
        logger.warn({ err }, 'Failed to register harness skill surfaces');
      }

      // Apply the approval preset from config (always_ask / smart_approve / low_risk_auto).
      created.approvalPolicy.setMode(
        config.harness?.interactive?.approval?.mode ?? 'smart_approve',
      );

      // Restore auto-apply monitors persisted by a previous process so
      // auto-applied changes stay supervised across restarts.
      await created.autoApplyMonitor.loadState();

      logger.info('Harness services initialized');
    } catch (err) {
      logger.warn({ err }, 'Failed to initialize harness services, continuing without');
      harnessServices = undefined;
    }
  }

  // Harness config hot-reload (via ConfigManager)
  if (harnessServices) {
    configManager.registerService('harness', {
      apply: async (newConfig) => {
        if (newConfig.harness?.rules) {
          harnessServices!.approvalPolicy.reload(newConfig.harness.rules);
        }
      },
    });
  }

  // 1.5 Initialize PromptManager (v5: centralized prompt management)
  const promptManager = new PromptManager({
    uiLanguage: config.uiLanguage ?? 'zh-CN',
  });
  logger.info('PromptManager initialized (v5)');

  // 2. Initialize database (includes V4 migration for project_id column)
  const db = openDatabase(config.database.path);

  // 3. Register custom providers defined in custom_providers.yaml or CUSTOM_PROVIDERS env
  registerCustomProviders(config, logger);

  // 3a. Initialize subscription service — injects OAuth API keys into providerKeys
  const subscriptionService = new SubscriptionService({
    dataDir: path.dirname(config.database.path),
    logger,
  });
  configManager.registerService('subscription', {
    apply: async (c) => {
      await subscriptionService.applyCredentialsToConfig(c);
    },
  });

  setVecLogger(logger);

  // Startup I/O that doesn't depend on each other runs in parallel:
  // memory services (SQLite + vector init), skill registry file scan,
  // computer-use service bring-up, and subscription credential injection.
  // Credentials only write config.providerKeys, which none of the other three
  // read during construction, so running them concurrently is race-free.
  // Each keeps its own error handling so a single failure degrades gracefully.
  const skillRegistry = new SkillRegistry();
  const [memoryServices, , cuServicesInit] = await Promise.all([
    createMemoryServices(config, logger, db),
    skillRegistry.load('./skills', logger).catch((err) => {
      logger.warn({ err }, 'Skill registry load failed — continuing without skills');
    }),
    createComputerUseServices(config, logger),
    subscriptionService.applyCredentialsToConfig(config).catch((err) => {
      logger.warn({ err }, 'Subscription credentials apply failed — continuing');
    }),
  ]);
  const {
    memoryRetriever,
    memoryWriter,
    memorySummarizer,
    sessionRepository,
    messageRepository,
    processedMessageRepository,
    episodeRepository,
    toolRunRepository,
    approvalRequestRepo,
    approvalDecisionRepository,
    personaStore,
  } = memoryServices;

  // Notes: capture → distill → draft → human review (MyDocs/NOTES_LAYER_PLAN.md).
  // Built here rather than inside `createMemoryServices` because notes are not
  // part of memory — they share the database and the aux model chain only.
  // `notes.enabled` is the one construction-time switch; every numeric knob is
  // read per call, so the settings tab does not need a restart.
  const notesServices = createNotesServices({
    config,
    db,
    logger,
    auxConfig: memoryServices.auxModelConfig,
  });

  // Voice gateway service (MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md). Inert at
  // construction: no provider connections/cache until `openCall()` and the
  // live config getter makes a hot reload apply to the next call. The WebUI
  // turn runner is attached in registerWebUIRoutes once the chat hub and
  // WebSocketManager exist.
  const voiceServices = createVoiceServices({
    config,
    logger,
    getConfig: () => loadConfig(),
    db,
  });

  const policyServices = createPolicyServices(config, db);
  const { approvalGate, replyApprovalRegistry, approvalResolution, policyCenter } = policyServices;

  const servicesRef: { current?: AppServices } = {};
  const toolServices = createToolServices({
    config,
    logger,
    memory: memoryServices,
    policyCenter,
    servicesRef,
  });
  const { toolRegistry, toolPlatformRegistry } = toolServices;

  // P1-4: Skill metrics service (tracks usage, success rates, feedback)
  const skillMetricsService = new SkillMetricsService(db);
  logger.info('Skill metrics service initialized (P1-4)');

  // P2-2: Skill improvement proposal generator —— 共享单例 + SQLite 持久化。
  // WebUI 各接口复用同一实例，apply/dismiss 状态跨请求、跨重启保留。
  const proposalGenerator = new ProposalGenerator(skillMetricsService, skillRegistry, db);
  logger.info('Skill proposal generator initialized (P2-2)');

  // ── Computer Use (extracted to composers/computer-use-services.ts) ──
  // Initialized in the parallel startup group above.
  const cuServices = cuServicesInit;
  const { computerUseHost, agentManagerRef, cuaSettingsRef } = cuServices;

  const channelServices = createChannelServices({
    config,
    logger,
    db,
    memory: memoryServices,
    tools: toolServices,
    agentManagerRef,
  });
  const {
    feishuClient,
    feishuAccountClients,
    feishuClients,
    commandRegistry,
    channelManager,
    extensionManager,
    servicesMap,
    botIdentity,
    apiDeps,
    cronDeliveryRegistry,
    agentManager,
  } = channelServices;

  // Load extensions from config directory — deferred to after all services
  // are created so extensions can resolve them via servicesMap.
  const extDir = config.extensions?.directory || 'extensions';

  // ── Agent services (extracted to composers/agent-services.ts) ──
  const agentServicesResult = createAgentServices({
    config,
    logger,
    db,
    toolRegistry,
    skillRegistry,
    memoryRetriever,
    personaStore,
    agentManager,
    computerUseHost,
    approvalGate,
    policyCenter,
    feishuClient,
    feishuClients,
    replyApprovalRegistry,
    approvalRequestRepo,
    approvalDecisionRepository,
    approvalResolution,
    promptManager,
    sessionRepository,
    messageRepository,
    episodeRepository,
    toolRunRepository,
    memorySummarizer,
    servicesRef,
    harnessServices,
  });
  const { agentFactory, orchestrator, agentService, cronServiceRef, modelName, userQuestionStore } =
    agentServicesResult;

  // One router per runnable Feishu account (legacy single-account config yields
  // exactly one, keyed `feishu`). Without any account, keep a standalone router
  // so the HTTP server / services shape stays valid when Feishu is disabled.
  const feishuRuntimes = feishuAccountClients.map((account) => {
    const router = new FeishuRouter({ logger, processedMessageRepository });
    router.startCleanup(60_000);
    return { account, router };
  });
  const fallbackFeishuRouter =
    feishuRuntimes.length === 0
      ? new FeishuRouter({ logger, processedMessageRepository })
      : undefined;
  fallbackFeishuRouter?.startCleanup(60_000);
  const feishuRouter = feishuRuntimes[0]?.router ?? fallbackFeishuRouter!;
  const chatQueue = new ChatQueue();
  chatQueue.setLogger(logger);

  // Register agentService so extensions can resolve it via api.getService()
  servicesMap.set('agentService', agentService);

  const schedulerServices = createSchedulers({
    config,
    logger,
    db,
    memory: memoryServices,
    cronDeliveryRegistry,
    agentService,
    modelName,
  });
  const { maintenanceScheduler, dreamCycle, cronService } = schedulerServices;
  cronServiceRef.current = cronService;
  servicesMap.set('cronService', cronService);

  // 14. Slash-command dependencies are channel-agnostic: they must exist even
  // when Feishu is disabled, because qq / telegram / wechat read them from the
  // services map.
  const commandDeps = createCommandDeps({
    config,
    logger,
    agentService,
    skillRegistry,
    cronService,
    feishuClient,
    agentManager,
    extensionManager,
    servicesMap,
    notesService: notesServices.notesService,
  });
  servicesMap.set('commandDeps', commandDeps);

  // 15. Wire up Feishu event routing (extracted to composers/feishu-services.ts).
  // One handler per runnable Feishu account so replies/media/approvals go back
  // through the app that received the message.
  if (feishuRuntimes.length > 0) {
    for (const runtime of feishuRuntimes) {
      const { account, router } = runtime;
      const { messageHandler } = createFeishuServices({
        config,
        logger,
        agentService,
        feishuClient: account.client,
        chatQueue,
        servicesMap,
        commandDeps,
        account: {
          key: account.key,
          appId: account.appId,
          allowedUsers: account.allowedUsers,
        },
      });

      router.on('im.message.receive_v1', async (context) => {
        await messageHandler.handle(context);
      });
    }
  } else {
    logger.info('Feishu channel disabled (no credentials) — message routing not registered');
  }

  // 14. Create HTTP server
  const serverPort = parseInt(process.env.OHMYAGENT_PORT || process.env.PORT || '9191', 10);
  const primaryFeishuAuth = {
    verificationToken:
      feishuAccountClients[0]?.verificationToken || config.feishu.verificationToken || undefined,
    encryptKey: feishuAccountClients[0]?.encryptKey || config.feishu.encryptKey || undefined,
  };
  const server = createFeishuServer({
    port: serverPort,
    feishuAuth: primaryFeishuAuth,
    feishuRouter,
    ...(feishuRuntimes.length > 0
      ? {
          feishuAccounts: feishuRuntimes.map(({ account, router }) => ({
            key: account.key,
            appId: account.appId,
            auth: {
              verificationToken: account.verificationToken || undefined,
              encryptKey: account.encryptKey || undefined,
            },
            router,
          })),
        }
      : {}),
    logger,
    // Card action callbacks arriving via HTTP webhook (approval buttons,
    // harness improvement proposal buttons, question answers).
    cardActionHandler: createWSCardActionHandler({
      agentFactory,
      replyApprovalRegistry,
      approvalDecisionRepository,
      approvalRequestRepo,
      userQuestionStore,
    }),
    rateLimit: {
      maxRequests: config.rateLimit.webhookMaxRequests,
      windowMs: config.rateLimit.webhookWindowMs,
    },
  });

  // Register the WebUI auth hook BEFORE extensions load. Fastify applies
  // onRequest hooks only to routes registered after the hook itself, so any
  // later registration would silently bypass authentication otherwise.
  // Extensions (e.g. channel QR config routes) register directly on this
  // instance during extensionManager.loadAll() below.
  server.addHook('onRequest', webuiAuthHook);

  // Register server so extensions can access it (e.g. for webhook routes)
  servicesMap.set('server', server);
  servicesMap.set('subscriptionService', subscriptionService);

  // QR session store for channel QR-based auto-configuration
  const qrSessionStore = new QrSessionStore();
  servicesMap.set('qrSessionStore', qrSessionStore);

  // ── User Question Sender registry ──
  // Channels register their UserQuestionSender implementations here during
  // extension startup. The ask_user_question tool looks up the sender via
  // getUserQuestionSender() in AppServices.
  const userQuestionSenderRegistry = new Map<
    string,
    import('../agent/user-question-port.js').UserQuestionSender
  >();
  function getUserQuestionSender(
    channel: string,
    _chatId: string,
    sessionId?: string,
  ): import('../agent/user-question-port.js').UserQuestionSender | undefined {
    // Session-specific lookup first (e.g. WebUI SSE connections)
    if (sessionId) {
      const sessionKey = `${channel}:${sessionId}`;
      if (userQuestionSenderRegistry.has(sessionKey)) {
        return userQuestionSenderRegistry.get(sessionKey);
      }
    }
    // Fall back to channel-wide sender (e.g. Feishu, Telegram, QQ). Account
    // keys are exact; a base channel key falls back to the first account of
    // that channel.
    const direct = userQuestionSenderRegistry.get(channel);
    if (direct) return direct;
    if (!channel.includes(':')) {
      for (const [key, sender] of userQuestionSenderRegistry) {
        if (key.startsWith(`${channel}:`)) return sender;
      }
    }
    return undefined;
  }

  // Make the user question sender registry available to all channel extensions
  servicesMap.set('userQuestionSenderRegistry', userQuestionSenderRegistry);
  servicesMap.set('userQuestionStore', userQuestionStore);

  // Registry bridging harness approval prompts (SSE) to the decide endpoint
  // (POST /api/harness/proposals/:id/decide).
  const harnessApprovalRegistry = new Map<
    string,
    (result: import('../harness/types.js').HarnessApprovalResult) => void
  >();
  servicesMap.set('harnessApprovalRegistry', harnessApprovalRegistry);

  // ── Register Feishu UserQuestionSender (one per account) ──
  if (feishuAccountClients.length > 0) {
    const { createFeishuUserQuestionSender } =
      await import('../../extensions/channel-feishu/render/user-question-sender.js');
    for (const account of feishuAccountClients) {
      userQuestionSenderRegistry.set(
        account.key,
        createFeishuUserQuestionSender({
          sendCard: (chatId: string, card: Record<string, unknown>) =>
            account.client.sendApprovalCard(chatId, card),
          updateCard: (messageId: string, card: Record<string, unknown>) =>
            account.client.updateMessage(messageId, 'interactive', card),
        }),
      );
    }
  }

  // Now that all services are created, load extensions
  await extensionManager.loadAll([extDir]);
  logger.info({ extCount: extensionManager.list().length }, 'V2 extensions loaded');

  // Bridge: register all channel adapters from ExtensionManager into ChannelManager
  // so ChannelManager.startAll() / stopAll() controls their lifecycle.
  for (const channel of extensionManager.getChannels()) {
    channelManager.register(channel);
  }

  // 15. Create WebSocket clients (one per Feishu account enabled in WS mode)
  const cardActionHandler = createWSCardActionHandler({
    agentFactory,
    replyApprovalRegistry,
    approvalDecisionRepository,
    approvalRequestRepo,
    userQuestionStore,
  });
  const wsClients: FeishuWSClient[] = [];
  for (const runtime of feishuRuntimes) {
    const { account, router } = runtime;
    if (!account.wsEnabled) continue;
    wsClients.push(
      new FeishuWSClient({
        appId: account.appId,
        appSecret: account.appSecret,
        eventHandler: async (event: unknown) => {
          await router.route(event);
        },
        cardActionHandler,
        logger,
      }),
    );
  }
  let wsClient: FeishuWSClient | undefined = wsClients[0];

  registerV4ToolDefinitions({
    config,
    logger,
    tools: toolServices,
    memory: memoryServices,
    // The notes service is the layer's only read path back to the model; absent
    // when `notes.enabled` is false, which is what keeps `notes_search` off.
    notes: notesServices.notesService,
    policyCenter,
    computerUseHost,
    agentManager,
    agentFactory,
    orchestrator,
  });

  // ── MCP runtime (design §4.2 / §9.1) ──
  // Assembled after the v4 definitions so MCP tools cannot be shadowed by a
  // later built-in registration, and before the HTTP server listens. Absent
  // (or disabled) `mcp:` config leaves `mcpManager` undefined and every MCP
  // path inert.
  const { mcpManager } = createMcpServices({ config, logger, toolPlatformRegistry, db });

  // A change to the MCP tool set (connect / disconnect / tools/list_changed)
  // must reach the model through a rebuilt Agent, because the tool array is
  // frozen at `factory.create()` time (§7.0). `invalidateRuntimes()` is
  // debounced, so registering N tools costs one rebuild, not N.
  mcpManager?.onToolsChanged(() => agentService.invalidateRuntimes());

  // ── Jev judgment kernel (MyDocs/JEV_JUDGE_KERNEL_PLAN.md M0) ──
  // Present only when `judge.enabled` resolves to a classifier model; every
  // failure here only logs — the judge must never crash bootstrap.
  const sendFreeJevNotice = createFreeJevNoticeSender({
    registry: cronDeliveryRegistry,
    logger,
  });
  const judgeLedger = new JudgeLedger({ logger });
  const judgeBreaker = new JudgeCircuitBreaker();
  // Free-Jev daily privacy notice (impl doc §3.3 + §9 row 7): once per user
  // per day while jev-1.13-free actually answers, via the channel delivery
  // clients (CronDeliveryRegistry). Noticed-on state persists as
  // ledger-adjacent metadata next to the JSONL files so a restart does not
  // repeat the notice.
  const judgeFreeJev = new FreeJevMonitor({
    onNotice: sendFreeJevNotice,
    stateFile: path.join(
      path.dirname(config.database.path),
      'judge-ledger',
      'free-jev-notice.json',
    ),
  });
  const buildJudgeEngine = (cfg: AppConfig): JudgeEngine | undefined => {
    try {
      const jc = cfg.judge;
      if (!jc?.enabled || !jc.provider || !jc.modelRef) return undefined;
      const resolver = new JudgeResolver({
        config: jc,
        logger,
        providerKeys: cfg.providerKeys,
        customProviders: cfg.customProviders,
        piAiProvider: cfg.piAi?.provider,
        piAiApiKey: cfg.piAi?.apiKey,
      });
      // Enabled + provider/modelRef must resolve to a classifier model; the
      // probe resolves the main chain (__probe__ never matches routes).
      const probe = resolver.resolveChain('__probe__');
      if (probe.tiers.length === 0) {
        logger.warn(
          { noKeyRefs: probe.noKeyRefs, unresolvableRefs: probe.unresolvableRefs },
          'Judge engine stays inactive: no usable judge in the main chain (decision points behave as off)',
        );
        return undefined;
      }
      logger.info(
        {
          judgeId: probe.tiers.map((t) => t.judgeId),
          fallbackTiers: jc.fallbackTiers?.length ?? 0,
        },
        'Judge engine enabled',
      );
      // A pruned point left in `judge.modes` is dead weight that makes the
      // operator believe a removed decision still runs. Name them once.
      const staleModes = Object.keys(jc.modes ?? {}).filter(
        (id) => id !== 'default' && !DECISION_POINT_IDS.includes(id),
      );
      if (staleModes.length > 0) {
        logger.warn(
          { staleModes },
          'judge.modes names decision points that no longer exist — remove them from config.yaml',
        );
      }
      return new JudgeEngine({
        config: jc,
        resolver: (pointId) => resolver.resolveChain(pointId),
        ledger: judgeLedger,
        breaker: judgeBreaker,
        freeJev: judgeFreeJev,
        logger,
      });
    } catch (err) {
      logger.warn({ err }, 'Judge engine init failed (judge stays disabled this run)');
      return undefined;
    }
  };
  const judge = buildJudgeEngine(config);

  // Kernel hooks (memory services / context transform / approval path) read
  // the engine through a module-level resolver; hot-reload rebuilds swap the
  // same ref so every hook sees the fresh engine without re-composition.
  const judgeRef: { engine: JudgeEngine | undefined } = { engine: judge };
  setJudgeEngineResolver(() => judgeRef.engine);

  // ─── Register skill management tools (deferrable via tool_search) ────

  const skillToolsDeps = {
    skillRegistry,
    skillsDir: './skills',
    getToolNames: () => toolRegistry.names(),
  };
  toolRegistry.register(createSkillLintTool(skillToolsDeps));
  toolRegistry.register(createSkillCreateTool(skillToolsDeps));
  toolRegistry.register(createSkillTestTool(skillToolsDeps));

  // ─── Assemble services ───

  const services: AppServices = {
    config,
    logger,
    db,
    toolRegistry,
    memoryRetriever,
    memoryWriter,
    memorySummarizer,
    sessionRepository,
    messageRepository,
    episodeRepository,
    toolRunRepository,
    notesService: notesServices.notesService,
    voiceService: voiceServices.voiceService,
    approvalGate,
    skillRegistry,
    skillMetricsService,
    proposalGenerator,
    agentFactory,
    agentService,
    feishuClient,
    feishuRouter,
    chatQueue,
    cronService,
    cronDeliveryRegistry,
    server,
    wsClient,
    computerUseHost,
    agentManager,
    commandRegistry,
    channelManager,
    extensionManager,
    // v4
    policyCenter,
    toolPlatformRegistry,
    orchestrator,
    // MCP (undefined unless `config.yaml` has an enabled `mcp:` section)
    mcpManager,
    // Judge kernel (undefined unless `judge.enabled` resolves to a classifier model)
    judge,
    // Subscription
    subscriptionService,
    // User question
    userQuestionStore,
    getUserQuestionSender,
    userQuestionSenderRegistry,
    // Channel bot display names (inbox group labels)
    botIdentity,
    // Harness
    harness: harnessServices,
    harnessApprovalRegistry,
    // Memory pipeline / nightly orchestration
    dreamCycle,
  };
  servicesRef.current = services;

  // ─── Bot layer (MyDocs/BOT_FEATURE_PLAN.md §17.1–17.2) ───
  // The ONE mount block this experimental layer gets in bootstrap. With
  // `bots:` absent or `bots.enabled: false`, `createBotRuntime` returns
  // `undefined` before constructing anything: no repository, no router, no
  // worker plane, no transport, and no service on `AppServices` — which is
  // exactly what the agent assembly checks before it looks for a bot. Nothing
  // above or below this block is reordered.
  const botRuntime = createBotRuntime({
    config,
    db,
    logger,
    resolveAgent: (agentId) => agentManager.get(agentId),
    policyCenter,
    getServices: () => servicesRef.current,
    // Job progress/completion is pushed through the same per-channel clients cron
    // results use (§8) — resolved at send time, so a channel that registers after
    // this line (extensions load later) is still reached.
    jobDelivery: cronDeliveryRegistry,
  });
  if (botRuntime) {
    services.bots = botRuntime;
  }

  // ─── Register WebUI routes (after services are assembled) ───

  // Mutable ref for onConfigReload callback — assigned later after all services
  // are created. Passed to config routes so PUT /api/config can trigger a full
  // hot-reload (critical for first-run setup wizard where config.yaml doesn't
  // exist at bootstrap time and the file watcher was never started).
  const onConfigSavedRef: { current?: (newConfig: AppConfig) => void } = {};

  // Register WebUI API routes + WebSocket on the Fastify server
  const { wsManager, bridgeRegistry } = await registerWebUIRoutes(server, {
    db,
    getConfig: () => loadConfig(),
    services,
    liveConfigRef: { current: config },
    onConfigSaved: (newConfig) => onConfigSavedRef.current?.(newConfig),
    onConfigChanged: createOnConfigChanged(logger),
    qrSessionStore,
    voiceService: voiceServices.voiceService,
  });

  // Store the Desktop Bridge registry so agent-factory can inject it into tool contexts
  servicesMap.set('desktopBridgeRegistry', bridgeRegistry);
  // Also set on the typed services object so getServices() can find it
  services.desktopBridgeRegistry = bridgeRegistry;

  // Register WebUI cron delivery — pushes scheduled reminders to the browser
  cronDeliveryRegistry.register('webui', {
    async deliver({ chatId, text, modelLabel, agentName }) {
      const parts: string[] = [];
      if (agentName) parts.push(agentName);
      parts.push(`定时提醒 · ${modelLabel}`);
      const msg = {
        type: 'cron_delivery',
        title: '定时任务提醒',
        text,
        footer: parts.join(' · '),
      };
      logger.info(
        { chatId, textLen: text.length, connectedClients: wsManager.connectedCount },
        '[cron-delivery:webui] broadcasting',
      );
      wsManager.broadcast(msg);
      logger.info({ chatId }, '[cron-delivery:webui] broadcast done');
    },
    // Plain-text one-liner without the reminder card chrome (system notice).
    async deliverNotice({ chatId, text }) {
      logger.info(
        { chatId, textLen: text.length, connectedClients: wsManager.connectedCount },
        '[cron-delivery:webui] broadcasting notice',
      );
      wsManager.broadcast({ type: 'system_notice', chatId, text });
    },
    // A completion wake answered inside the session (§16.3): there is no message
    // to print — the assistant row is already persisted — the browser only has to
    // reread the transcript it is showing.
    async deliverAgentAnswer({ sessionId }) {
      wsManager.broadcast({ type: 'agent_turn_complete', sessionId, status: 'success' });
    },
    // Bot job updates are a structured event, not a chat line: the WebUI's job
    // panel (§16.4) keys on `jobId` and never renders these as messages in the
    // transcript. The browser pushes for progress and completion both.
    // `taskView` marks it as a client that can show lifecycle ticks too, so a
    // task appears in the dock at dispatch instead of at its first output line.
    taskView: true,
    async deliverJobUpdate({ chatId, jobId, text, phase, task }) {
      wsManager.broadcast({
        type: 'bots.job.updated',
        chatId,
        jobId,
        phase,
        text,
        timestamp: Date.now(),
        // The task view is flat on the frame (title/rootJobId/round/status/
        // elapsedMs/budgetMs/stage/stageHistory/silenceMs/outputChars/exitCode): the UI
        // lane reads exactly those names. `text` stays byte-identical above so
        // the channels that only consume it are unaffected.
        ...(task ?? {}),
      });
    },
  });

  // ─── WebUI serving (single port — same as API server) ───
  //
  // Two modes:
  //   Dev  (ui/src exists) → Vite middleware for fast transforms + HMR
  //   Prod (no ui/src)     → pre-built static files from ui/dist
  //
  // Both use /webui/ prefix on the SAME Fastify server — no second port.
  // Skip in test environments — the mock server doesn't support these plugins.

  // ─── WebUI middleware (extracted to webui/setup-vite.ts) ───
  const { viteDevServer } = await setupWebUIMiddleware({
    server,
    logger,
    isTest: !!process.env.VITEST || process.env.NODE_ENV === 'test',
    uiRoot: path.join(process.cwd(), 'ui'),
  });

  // ─── Hot reload: watch config.yaml and .env for changes ───
  const yamlPath = process.env.CONFIG_FILE || './config.yaml';
  let mcpReloadQueue: Promise<void> = Promise.resolve();

  const onConfigReload = (newConfig: AppConfig) => {
    // ── Detect which sections changed (before overwriting old config) ──
    const oldConfig = config;
    const restartReasons: string[] = [];

    // Channel configs (feishu, telegram, wechat, qq) require restart
    const channelKeys = ['feishu', 'telegram', 'wechat', 'qq'] as const;
    for (const key of channelKeys) {
      if (JSON.stringify(oldConfig[key]) !== JSON.stringify(newConfig[key])) {
        restartReasons.push('channels');
        break; // one channel change is enough
      }
    }

    // Embedding config requires restart
    if (JSON.stringify(oldConfig.embedding) !== JSON.stringify(newConfig.embedding)) {
      restartReasons.push('embedding');
    }

    // Database path requires restart
    if (oldConfig.database?.path !== newConfig.database?.path) {
      restartReasons.push('database');
    }

    // The bot layer is *built* once, by bootstrap, so turning it on (or off) is
    // the one bot change a reload cannot apply: everything else — `bots.items`,
    // `workers`, bindings — is swapped below without restarting.
    const botsEnabled = (c: AppConfig): boolean => c.bots?.enabled === true;
    if (botsEnabled(oldConfig) !== botsEnabled(newConfig)) {
      restartReasons.push('bots');
    }

    // Replace the closure-level config reference so all downstream callbacks
    // (ReplyDispatcher, cron delivery, etc.) pick up the new values.
    config = newConfig;

    // ── Bot layer: swap config, keep running jobs (§17.4) ──
    // The runtime re-materialises `bots:` / `workers:` and the plane swaps the
    // config its next admission reads. In-flight jobs keep their plan and their
    // transport, and a bot removed from the file simply no longer routes.
    if (services.bots && botsEnabled(newConfig)) {
      services.bots.reload(newConfig);
    }

    // ── Judge kernel: rebuild the engine when the judge section changed ──
    // (ledger + breaker state are shared across rebuilds). Failures only log.
    // The resolver also reads provider_keys / customProviders / piAi at build
    // time, so key changes must rebuild too — otherwise adding a key after the
    // judge section was saved would never activate the engine.
    const judgeRelevantConfig = (c: AppConfig): unknown =>
      JSON.stringify([
        c.judge ?? null,
        c.providerKeys ?? null,
        c.customProviders ?? null,
        c.piAi ?? null,
      ]);
    if (judgeRelevantConfig(oldConfig) !== judgeRelevantConfig(newConfig)) {
      const rebuilt = buildJudgeEngine(newConfig);
      services.judge = rebuilt;
      if (servicesRef.current) servicesRef.current.judge = rebuilt;
      judgeRef.engine = rebuilt;
      // Keep the autopilot lifecycle in sync with enable/disable flips.
      stopJudgeAutopilot();
      stopJudgeAutopilot = startJudgeAutopilot({
        ledgerDir: './data/judge-ledger',
        judge: newConfig.judge,
        getConfig: () => loadConfig(),
        logger,
      });
    }

    // Update servicesRef so tools reading ctx.services.config see new values
    if (servicesRef.current) {
      servicesRef.current.config = newConfig;
    }

    // Update extension API's config ref so channels using api.getConfig() see new values
    apiDeps.config = newConfig;

    // ── Services migrated to configEventBus ─────────────────────────────
    // Most services now self-register via configEventBus.onReload() at
    // their construction sites. Only a few remain inline due to mutable
    // refs or dynamic API surface.

    // Computer use: re-compute settings from new config (mutable ref)
    cuaSettingsRef.current = normalizeComputerUseSettings(newConfig.computerUse);

    // ── MCP servers: reconcile connections and the registered tool set ──
    // The manager re-reads `config.yaml` itself through its `resolveConfig`
    // hook, so a hand-edit caught by the file watcher and a WebUI save both
    // take the same path. Without this branch the manager would never learn
    // about an externally edited section (design §5.4).
    // Do not block config watchers on a cold `npx -y`, but serialize MCP
    // reconciliation so overlapping reload events cannot race tool registration.
    if (mcpManager) {
      const queuedReload = mcpReloadQueue.then(() => mcpManager!.reload());
      mcpReloadQueue = queuedReload.then(
        () => undefined,
        (err: unknown) => {
          logger.warn({ err }, 'MCP reload failed');
        },
      );
    }

    // Rate limiter: dynamic method on Fastify server (typed via FastifyWithRateLimit)
    if (hasRateLimitPlugin(server)) {
      server.updateRateLimit?.({
        maxRequests: newConfig.rateLimit.webhookMaxRequests,
        windowMs: newConfig.rateLimit.webhookWindowMs,
      });
    }

    // ── Fire ConfigManager two-phase reload ──────────────────────────
    // Validates all registered services, applies them in order, then
    // fires configEventBus for backward-compat listeners. Individual
    // apply failures are logged but do not block other services.
    configManager
      .reload(newConfig)
      .then((result) => {
        if (!result.success && result.errors.length > 0) {
          logger.warn({ errors: result.errors }, 'Config reload completed with errors');
        }
      })
      .catch((err) => {
        logger.warn({ err }, 'Config reload unexpected failure');
      });

    // ── Log and notify ──────────────────────────────────────────────────
    const restartMsg =
      restartReasons.length > 0 ? `; ${restartReasons.join('/')} require restart` : '';

    logger.info(
      {
        logLevel: newConfig.logging.level,
        uiLanguage: newConfig.uiLanguage,
        memoryAutoRecall: newConfig.memory.autoRecall,
        fallbackModels: newConfig.fallbackModels,
        agents: (newConfig.agents ?? []).length,
        cronEnabled: newConfig.cron.enabled,
        restartReasons: restartReasons.length > 0 ? restartReasons : undefined,
      },
      `config reloaded (hot-reloaded items applied${restartMsg})`,
    );

    // Push restart notification to WebUI when channels/embedding/database changed
    if (restartReasons.length > 0) {
      try {
        wsManager.broadcast({
          type: 'config_changed',
          restartRequired: true,
          restartReasons,
          timestamp: Date.now(),
        });
      } catch {
        // wsManager might not be ready yet (first-run setup wizard)
      }
    }
  };

  // Wire up the onConfigReload callback so PUT /api/config can trigger hot-reload
  onConfigSavedRef.current = onConfigReload;

  // Judge ledger audit: diagnostic only (promotion/demotion is retired), and
  // inert unless `judge.autopilot.enabled`. Restarted on judge-relevant hot
  // reload so the enable flag stays in sync.
  let stopJudgeAutopilot = startJudgeAutopilot({
    ledgerDir: './data/judge-ledger',
    judge: config.judge,
    getConfig: () => loadConfig(),
    logger,
  });

  setWatcherLogger(logger);
  startConfigWatcher(yamlPath, onConfigReload);

  // Also watch .env so API keys and env-only settings take effect without restart.
  // The desktop sidecar points OHMYAGENT_ENV_FILE at the user-data .env; plain
  // Node deployments fall back to ./.env in the process working directory.
  const envPath = process.env.OHMYAGENT_ENV_FILE || './.env';
  startEnvWatcher(envPath, yamlPath, onConfigReload);

  // `start` must be able to roll back through `stop` when the HTTP listen fails,
  // so the container needs a name: referring to the sibling method as a bare
  // `stop()` throws ReferenceError and replaces the real error (e.g.
  // EADDRINUSE) with "stop is not defined".
  const app: BootstrapResult = {
    services,

    start: async () => {
      // Print WebUI access info. When the token is injected via env (desktop
      // shell persists it in desktop-config.json; ops set WEBUI_TOKEN) the
      // value is already known to the operator — don't also write it into
      // long-lived application logs. Only the ephemeral generated token is
      // logged, since that's the only place it appears.
      const webuiToken = getWebUIToken();
      if (process.env.OMA_WEBUI_TOKEN || process.env.WEBUI_TOKEN) {
        logger.info('WebUI token: injected via environment (OMA_WEBUI_TOKEN / WEBUI_TOKEN)');
      } else {
        logger.info({ token: webuiToken }, 'WebUI token (use this to log in)');
      }

      // V2: Start all channels (via extensions)
      try {
        await channelManager.startAll();
      } catch (err) {
        logger.warn({ err }, 'ChannelManager start failed (non-fatal)');
      }

      // Start cron scheduler
      if (config.cron.enabled) {
        cronService.start();
        logger.info('Cron scheduler started');
      }

      // Start maintenance scheduler (day-time interval jobs)
      maintenanceScheduler.start();
      logger.info('MaintenanceScheduler started');

      // Start DreamCycle (nightly heavy orchestration)
      dreamCycle.start();
      logger.info('DreamCycle scheduler started');

      // Start WebSocket clients if enabled
      for (const client of wsClients) {
        await client.start();
        logger.info('WebSocket client started');
      }

      // Start HTTP server (always, even with WS — serves /health and /webhook/card)
      const bindHost = process.env.OHMYAGENT_BIND_ADDRESS || '0.0.0.0';
      try {
        await server.listen({ port: serverPort, host: bindHost });
      } catch (err) {
        // Listen failure (e.g. port already in use) must not leave the process
        // half-initialized with running channels/schedulers/timers — roll back
        // via stop() so the caller's exit path finds a clean state.
        logger.error({ err }, 'server.listen failed — rolling back started services');
        await app.stop().catch(() => {
          /* best-effort rollback */
        });
        throw err;
      }
      logger.info(`Server started on port ${serverPort}`);

      // v44: jobs a previous process settled (or died running) whose conversation
      // was never told. Deliberately after `listen`: a wake runs a whole agent
      // turn with tools, and a bot layer that cannot reach its channels yet would
      // burn the notice on a failed turn. The sweep is bounded (24 h) and runs one
      // wake at a time, so a restart after an outage does not stall the boot.
      // Order matters: ask the workers first (a job that finished after the phone
      // died is settled with its real verdict), then deliver whatever notices are
      // still owed — including the ones recovery just produced.
      await botRuntime?.recoverJobs();
      botRuntime?.recoverWakes();
    },

    stop: async () => {
      // During app shutdown (especially on Windows Electron), pino's transport
      // worker thread may exit before we finish logging. Patch the logger in-place
      // so ALL services holding a reference (wsClient, channels, etc.) are safe.
      safeLogWrapper(logger);

      try {
        // Stop MCP servers early: closing a stdio server runs the transport's
        // stdin-close → SIGTERM → SIGKILL sequence on the server's whole
        // process group, which needs a live event loop to reap (§9.3).
        await mcpManager?.stop();

        // V2: Stop all channels
        await channelManager.stopAll();

        // Stop cron scheduler and flush queued job persistence
        await cronService.stop();

        // Stop the QR session prune timer (otherwise it outlives shutdown)
        qrSessionStore.destroy();

        // Drop bot-name retry/refresh timers
        botIdentity.dispose();

        // Stop maintenance scheduler and DreamCycle
        maintenanceScheduler.stop();
        await dreamCycle.stop();

        // Stop hot-reload watchers
        stopConfigWatcher();
        stopEnvWatcher();

        // Stop WebSocket clients
        for (const client of wsClients) {
          client.stop();
        }
        if (wsClients.length > 0) logger.info('[OhMyAgent] WebSocket client stopped');

        // Stop periodic dedup cleanup timers
        for (const runtime of feishuRuntimes) runtime.router.stopCleanup();
        fallbackFeishuRouter?.stopCleanup();
        logger.info('[OhMyAgent] Dedup cleanup timer stopped');

        // Bot layer (§7.5): terminate the jobs this process started and leave
        // their rows `orphaned`, BEFORE the database closes — the final status
        // write is the whole point. Bounded, and never allowed to fail the
        // shutdown path: a hung SSH must not delay process exit past the
        // supervisor's kill window.
        if (services.bots) {
          // Attach the handler BEFORE racing: the loser of the race keeps running,
          // and its final `orphanLive()` write lands after `db.close()` below. An
          // unhandled rejection there would reach src/index.ts and turn a slow
          // shutdown into a fatal exit — exactly the hung-SSH case this bound is for.
          const shutdown = services.bots
            .shutdown()
            .catch((err: unknown) =>
              logger.warn({ err }, '[bots] shutdown failed — process exit will reap it'),
            );
          try {
            await withTimeout(shutdown, 5_000, 'bot plane shutdown timed out');
          } catch (err) {
            logger.warn({ err }, '[bots] shutdown did not finish — process exit will reap it');
          }
        }

        // Close Vite dev server if active
        if (viteDevServer) {
          await viteDevServer.close();
          logger.info('[OhMyAgent] Vite dev server stopped');
        }
      } catch (err) {
        // Worker threads or other resources may have exited — not actionable
        console.error('[OhMyAgent] Error during shutdown:', err);
      }

      // Critical cleanup: always attempt to close server and DB,
      // even if the sequence above errored partway through.
      // server.close() waits for open connections to end — the WebUI's
      // WebSocket (desktop window still open during a tray quit) never does,
      // so close() hangs forever and the shell's graceful-exit deadline
      // force-kills the process. Bound the wait, then force-close any
      // remaining connections so the process exits cleanly on its own.
      try {
        await Promise.race([server.close(), new Promise((resolve) => setTimeout(resolve, 3000))]);
      } catch {
        /* already closed */
      }
      try {
        // SAFETY: Fastify's public types predate closeAllConnections (Node 18.2+); the runtime method exists on the underlying http.Server.
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      } catch {
        /* no-op */
      }
      try {
        db.close();
      } catch {
        /* already closed or unreachable */
      }
      logger.info('[OhMyAgent] HTTP server + database closed');

      logger.info('[OhMyAgent] Shutdown complete');
    },
  };

  return app;
}
