/**
 * Agent Services Composer
 *
 * Extracted from bootstrap.ts (Phase 9d). Creates the agent factory,
 * orchestrator, agent service, and Vision Bridge in dependency order.
 */

import { getDefaultModel } from '../../provider/pi-ai-setup.js';
import { getModel, completeSimple } from '@earendil-works/pi-ai';
import { createAgentFactory, resolveProviderApiKey } from '../../agent/agent-factory.js';
import { grantFileServeAccess } from '../webui/files-routes.js';
import { AgentService } from '../../agent/agent-service.js';
import { VisionBridgeService } from '../../vision-bridge/vision-bridge-service.js';
import { ReplyDispatcher } from '../../../extensions/channel-feishu/render/reply-dispatcher.js';
import {
  renderApprovalCard,
  renderApprovalResultCard,
} from '../../../extensions/channel-feishu/render/approval-card-renderer.js';
import { createFeishuApprovalUiPort } from '../../../extensions/channel-feishu/render/approval-ui-port-feishu.js';
import { baseChannel } from '../../channel/channel-accounts.js';
import type { ApprovalUiPort } from '../../agent/approval-ui-port.js';
import { OrchestratorImpl } from '../../orchestrator/orchestrator.js';
import { InMemoryAgentRunStore } from '../../orchestrator/agent-run-store.js';
import { InMemoryTaskRunStore } from '../../orchestrator/task-run-store.js';
import { PermissionInheritanceServiceImpl } from '../../orchestrator/permission-inheritance.js';
import { ApprovalStateSyncImpl } from '../../orchestrator/approval-state-sync.js';
import { PendingApprovalStore } from '../../agent/approval-store.js';
import { SessionContextSummaryRepository } from '../../memory/repositories/session-context-summary-repository.js';
import { UserQuestionStore } from '../../agent/user-question-store.js';
import { configEventBus } from '../config-event-bus.js';
import type { AppServices } from '../types.js';
import type { Logger } from 'pino';
import path from 'node:path';

// ─── Types ───

export interface AgentServicesResult {
  agentFactory: ReturnType<typeof createAgentFactory>;
  orchestrator: OrchestratorImpl;
  orchestratorRef: { current?: OrchestratorImpl };
  agentService: AgentService;
  cronServiceRef: { current: import('../../cron/service.js').CronService | undefined };
  modelName: string;
  userQuestionStore: UserQuestionStore;
}

export interface AgentServicesInput {
  config: import('../types.js').AppConfig;
  logger: Logger;
  db: ReturnType<typeof import('../../memory/db.js').openDatabase>;
  toolRegistry: import('../types.js').ToolRegistry;
  skillRegistry: import('../../skills/skill-registry.js').SkillRegistry;
  memoryRetriever: import('../../memory/memory-retriever.js').MemoryRetriever;
  personaStore?: import('../../memory/persona-store.js').PersonaStore;
  agentManager: import('../../agent/agent-manager.js').AgentManager;
  computerUseHost?: import('../../computer-use/computer-host.js').ComputerUseHost;
  approvalGate: import('../types.js').ApprovalGate;
  policyCenter?: import('../../policy/policy-center.js').PolicyCenter;
  /** Undefined when the Feishu channel is disabled or has no credentials. */
  feishuClient?: import('../../../extensions/channel-feishu/feishu-client.js').FeishuClient;
  /** All Feishu account clients keyed by channel key (`feishu` / `feishu:<id>`). */
  feishuClients?: Map<
    string,
    import('../../../extensions/channel-feishu/feishu-client.js').FeishuClient
  >;
  replyApprovalRegistry: any;
  approvalRequestRepo: any;
  approvalDecisionRepository: any;
  approvalResolution: any;
  promptManager: import('../../prompt/prompt-manager.js').PromptManager;
  sessionRepository: import('../../memory/repositories/session-repository.js').SessionRepository;
  messageRepository: import('../../memory/repositories/message-repository.js').MessageRepository;
  episodeRepository: import('../../memory/repositories/episode-repository.js').EpisodeRepository;
  toolRunRepository: import('../../memory/repositories/tool-run-repository.js').ToolRunRepository;
  memorySummarizer: import('../../memory/memory-summarizer.js').MemorySummarizer;
  servicesRef: { current?: AppServices };
  harnessServices?: import('../../harness/factory.js').HarnessServices;
}

// ─── Helpers ───

function formatDisplayModel(provider: string | undefined, model: string | undefined): string {
  if (!provider && !model) return 'unknown';
  if (!provider) return model ?? 'unknown';
  if (!model) return provider;
  if (model.startsWith(`${provider}/`)) return model;
  return `${provider}/${model}`;
}

// ─── Composer ───

export function createAgentServices(input: AgentServicesInput): AgentServicesResult {
  const {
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
    approvalResolution,
    promptManager,
    sessionRepository,
    messageRepository,
    episodeRepository,
    toolRunRepository,
    memorySummarizer,
    servicesRef,
    harnessServices,
  } = input;

  const cronServiceRef: { current: import('../../cron/service.js').CronService | undefined } = {
    current: undefined,
  };
  const orchestratorRef: { current?: OrchestratorImpl } = {};

  // ── Agent factory ──

  // Compression summaries survive restarts here: a cold session resumes from
  // the stored summary plus the rows written after it, instead of rebuilding
  // context from a bare tail it cannot know was already summarized.
  const contextSummaryRepository = new SessionContextSummaryRepository(db);

  // The port is only useful with a client; without one there is nothing to
  // render approvals into and the agent layer falls back to its own path.
  // With multiple Feishu accounts the port picks the client that owns the
  // turn's channel key (legacy key `feishu` / named `feishu:<id>`).
  const approvalPorts = new Map<string, ApprovalUiPort>();
  if (feishuClients && feishuClients.size > 0) {
    for (const [key, client] of feishuClients) {
      approvalPorts.set(
        key,
        createFeishuApprovalUiPort({ feishuClient: client, registry: replyApprovalRegistry }),
      );
    }
  } else if (feishuClient) {
    approvalPorts.set(
      'feishu',
      createFeishuApprovalUiPort({ feishuClient, registry: replyApprovalRegistry }),
    );
  }
  const defaultApprovalKey = approvalPorts.has('feishu')
    ? 'feishu'
    : approvalPorts.keys().next().value;
  const approvalPort: ApprovalUiPort | undefined =
    approvalPorts.size > 0
      ? {
          getSession(ctx, cache) {
            const key =
              ctx.channel && approvalPorts.has(ctx.channel)
                ? ctx.channel
                : (defaultApprovalKey as string);
            return approvalPorts.get(key)!.getSession(ctx, cache);
          },
        }
      : undefined;

  // ── User Question Store (shared across all channels for ask_user_question tool) ──
  // Questions wait indefinitely — no auto-timeout. Escape hatches: any new
  // message answers/cancels the question, /stop rejects it.
  const userQuestionStore = new UserQuestionStore();

  const agentFactory = createAgentFactory(
    {
      config,
      toolRegistry,
      skillRegistry,
      defaultModel: undefined,
      memoryRetriever,
      personaStore,
      agentManager,
      computerUseHost,
    },
    {
      approvalGate,
      feishuClient,
      approvalTimeoutMs: config.tools.shellApprovalTimeoutSec * 1000,
      approvalTimeoutAction: config.tools.shellApprovalTimeoutAction,
      shellEnabled: config.tools.shellEnabled,
      approvalRequestRepo,
      contextSummaryRepository,
      approvalPort,
      cronServiceFactory: () => cronServiceRef.current,
      policyCenter,
      orchestratorFactory: () => orchestratorRef.current,
      getServices: () => servicesRef.current,
      onApprovalAutoReject: (requestId, reason) => {
        try {
          const msgId = `approval-${requestId}`;
          const row = db.prepare('SELECT metadata FROM messages WHERE id = ?').get(msgId) as
            { metadata: string | null } | undefined;
          if (row) {
            let meta: Record<string, unknown> = {};
            try {
              meta = row.metadata ? JSON.parse(String(row.metadata)) : {};
            } catch {
              /* ignore */
            }
            const approval = (meta.approval || {}) as Record<string, unknown>;
            // A decision the user already made is final. `recoverFromDB()` runs
            // for every row still marked pending, and before resolutions were
            // persisted that included approvals the user had just granted — the
            // transcript then showed a granted command as "auto-rejected".
            // Keep the human decision and stop here: the card was already
            // replaced on every channel when it resolved.
            if (approval.status === 'approved' || approval.status === 'rejected') {
              logger.info(
                { requestId, reason, status: approval.status },
                'Skipped auto-reject for an already-decided approval',
              );
              return;
            }
            approval.status = 'rejected';
            approval.decision = 'reject_once';
            approval.timeoutReason = reason;
            meta.approval = approval;
            db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(
              JSON.stringify(meta),
              msgId,
            );
          }
        } catch (err) {
          logger.warn({ err, requestId }, 'Failed to update approval message on auto-reject');
        }

        if (!feishuClient?.updateMessage || !approvalRequestRepo) return;
        const req = approvalRequestRepo.findById(requestId);
        if (!req?.card_message_id || !req.chat_id) return;
        const tracker = replyApprovalRegistry.get(req.card_message_id);
        if (tracker) {
          tracker.clearApprovalMessageId(requestId);
        }
        const resultCard = renderApprovalResultCard(
          'reject_once',
          {
            id: requestId,
            command: req.command_text ?? 'unknown',
            risk: (req.risk_level as 'low' | 'medium' | 'high') ?? 'low',
            sessionId: req.session_key,
            timestamp: Date.now(),
          },
          reason === 'timeout' || reason === 'expired_before_recovery'
            ? 'timeout'
            : reason === 'steered'
              ? 'steered'
              : 'restart',
        );
        feishuClient
          .updateMessage(req.card_message_id, 'interactive', resultCard)
          .catch((err: unknown) => {
            logger.warn({ err, requestId }, 'Failed to update approval result card — non-critical');
          });
      },
      onFileServeApproved: ({ path }) => {
        // Report #6b option B: a human just approved a file-access card, so the
        // approved path becomes servable by the WebUI for the allowlist TTL.
        grantFileServeAccess(path);
      },
      logger,
      promptManager,
      userQuestionStore,
    },
  );
  configEventBus.onReload((c) => {
    agentFactory.updateConfig(c);
    // Keep persistence options in sync so config edits take effect
    // immediately without restart.
    if (persistenceOpts) {
      persistenceOpts.summarizeInterval = c.memory.summarizeInterval;
    }
  });

  // ── Orchestrator ──

  const agentRunStore = new InMemoryAgentRunStore();
  const taskRunStore = new InMemoryTaskRunStore();
  const permissionInheritance = new PermissionInheritanceServiceImpl(policyCenter!);

  const sendApprovalToChat = async (chatId: string, approval: any): Promise<string> => {
    if (!feishuClient?.sendApprovalCard) {
      logger.warn(
        { approvalId: approval.id, chatId },
        'No Feishu approval sender available for routed child approval',
      );
      return `approval-msg-${Date.now()}`;
    }
    const card = renderApprovalCard({
      id: approval.id,
      command: approval.subject ?? approval.kind,
      risk: approval.risk ?? 'medium',
      reason: approval.reason,
      sessionId: approval.sessionId ?? chatId,
      timestamp: Date.now(),
    });
    return feishuClient.sendApprovalCard(chatId, card);
  };

  const orchestratorPendingStore = new PendingApprovalStore();

  const approvalStateSync = new ApprovalStateSyncImpl({
    approvalResolution,
    pendingApprovals: orchestratorPendingStore,
    sendApprovalToChat,
  });

  const orchestrator = new OrchestratorImpl({
    agentRunStore,
    taskRunStore,
    permissionInheritance,
    approvalStateSync,
    policyCenter: policyCenter!,
    agentFactory,
    agentManager,
    pendingApprovals: orchestratorPendingStore,
    logger,
  });
  orchestratorRef.current = orchestrator;

  // ── Agent service ──

  const resolvedDefault = getDefaultModel(config);
  const modelName = formatDisplayModel(resolvedDefault?.provider, resolvedDefault?.id);

  // Vision Bridge: lazy init on first image analysis
  type VB = import('../../vision-bridge/vision-bridge-types.js').VisionBridgeConfig;
  const imgBridgeCfg = (config.multimodal?.image?.bridge ?? {}) as Partial<VB>;
  const visionBridgeConfig: VB = {
    enabled: imgBridgeCfg.enabled ?? (config as any).visionBridge?.enabled ?? false,
    modelRef: imgBridgeCfg.modelRef ?? (config as any).visionBridge?.modelRef,
    apiKey: imgBridgeCfg.apiKey ?? (config as any).visionBridge?.apiKey,
    baseUrl: imgBridgeCfg.baseUrl ?? (config as any).visionBridge?.baseUrl,
    timeoutMs: imgBridgeCfg.timeoutMs ?? (config as any).visionBridge?.timeoutMs ?? 120_000,
    maxNoteChars: imgBridgeCfg.maxNoteChars ?? (config as any).visionBridge?.maxNoteChars ?? 3200,
    maxCacheEntries:
      imgBridgeCfg.maxCacheEntries ?? (config as any).visionBridge?.maxCacheEntries ?? 256,
  };
  let _visionBridge: VisionBridgeService | undefined;
  const getVisionBridge = (): VisionBridgeService | undefined => {
    if (!visionBridgeConfig.enabled) return undefined;
    if (!_visionBridge) {
      _visionBridge = new VisionBridgeService(
        visionBridgeConfig,
        config.customProviders ?? [],
        logger,
      );
      logger.info({ modelRef: visionBridgeConfig.modelRef }, 'Vision Bridge enabled (lazy init)');
    }
    return _visionBridge;
  };

  // v10: extracted to variable so config-event handler can update fields
  // (e.g. summarizeInterval) at runtime without restart.
  const persistenceOpts = {
    sessionRepository,
    messageRepository,
    episodeRepository,
    toolRunRepository,
    memorySummarizer,
    summarizeInterval: config.memory.summarizeInterval,
    contextSummaryRepository,
    // A cold session replays the same archived-results index the transform
    // injects on a trim; same default directory the factory gives OffloadStore.
    offloadDir: config.memory.offloading?.enabled
      ? config.memory.offloading.refDir || path.dirname(config.database.path)
      : undefined,
    logger,
  };

  // ── Wire harness LLM caller if harness services are available ──
  if (harnessServices) {
    const mainModel = getDefaultModel(config);
    harnessServices.optimizer.setLlmCaller(
      async (systemPrompt: string, userMessage: string, model?: string) => {
        let resolvedModel: ReturnType<typeof getModel> | undefined;

        if (!model) {
          // System default: use the main agent model
          resolvedModel = mainModel;
        } else {
          // Specific model: parse provider/modelId
          const slashIdx = model.indexOf('/');
          if (slashIdx > 0) {
            const provider = model.slice(0, slashIdx);
            const modelId = model.slice(slashIdx + 1);
            resolvedModel = getModel(provider, modelId);
          }
        }

        if (!resolvedModel) {
          throw new Error(
            `HarnessOptimizer: unable to resolve model "${model || 'default'}". ` +
              'Check that the provider and model ID are correct.',
          );
        }

        const response = await completeSimple(
          resolvedModel as any,
          {
            systemPrompt,
            messages: [
              {
                role: 'user' as const,
                content: [{ type: 'text' as const, text: userMessage }],
                timestamp: Date.now(),
              },
            ],
          },
          {
            maxTokens: 1024,
            signal: AbortSignal.timeout(30_000),
            // Custom providers (e.g. agnes) are not covered by the compat
            // completeSimple env-key injection — resolve the key explicitly
            // or the call fails with "No API key for provider".
            apiKey: resolveProviderApiKey(config, resolvedModel.provider),
          },
        );

        return response.content
          .filter((c: any) => c.type === 'text')
          .map((c: any) => c.text)
          .join('');
      },
    );
    logger.info('Harness LLM caller wired');
  }

  const pickFeishuClient = (channelKey?: string) => {
    if (channelKey) {
      const direct = feishuClients?.get(channelKey);
      if (direct) return direct;
      if (baseChannel(channelKey) === 'feishu') {
        const legacy = feishuClients?.get('feishu');
        if (legacy) return legacy;
        const first = feishuClients?.values().next().value;
        if (first) return first;
      }
    }
    return feishuClient;
  };

  const agentService = new AgentService(
    agentFactory,
    (chatId: string, messageId?: string, agentId?: string, channelKey?: string) => {
      const agentName = agentId ? agentManager.get(agentId)?.name : undefined;
      return new ReplyDispatcher({
        feishuClient: pickFeishuClient(channelKey),
        chatId,
        messageId,
        model: modelName,
        agentName,
        footerConfig: config.footer,
        showToolCalls: config.feishu.showToolCalls !== false,
        showSkillCalls: config.feishu.showSkillCalls !== false,
        logger,
      });
    },
    persistenceOpts,
    getVisionBridge,
    config.multimodal?.image?.mode ?? 'native_first',
    harnessServices,
    // Skill self-evolution feedback loop: lets AgentService reach
    // skillMetricsService (recordSatisfaction / recordCompletion / getStats).
    () => servicesRef.current,
    // P1 M6: turn-level watchdog (seconds → ms; 0 disables)
    (config.agent?.turn_timeout_sec ?? 300) * 1000,
    // Transient provider/transport error retries (0 disables)
    config.agent?.max_retries ?? 2,
  );

  return {
    agentFactory,
    orchestrator,
    orchestratorRef,
    agentService,
    cronServiceRef,
    modelName,
    userQuestionStore,
  };
}
