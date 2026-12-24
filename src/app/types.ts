// ---------------------------------------------------------------------------
// Global type definitions for OhMyAgent
// ---------------------------------------------------------------------------

import type { Logger } from 'pino';
import type Database from 'better-sqlite3';
import type { AgentFactory } from '../agent/agent-factory.js';
import type { AgentService } from '../agent/agent-service.js';
import type { AgentManager } from '../agent/agent-manager.js';
import type { ChannelManager } from '../channel/channel-manager.js';
import type { CommandRegistry } from '../commands/command-registry.js';
import type { ExtensionManager } from '../extensions/extension-manager.js';
import type { MemoryRetriever } from '../memory/memory-retriever.js';
import type { MemoryWriter } from '../memory/memory-writer.js';
import type { MemorySummarizer } from '../memory/memory-summarizer.js';
import type { DreamCycle } from '../memory/dream-cycle.js';
import type { SessionRepository } from '../memory/repositories/session-repository.js';
import type { MessageRepository } from '../memory/repositories/message-repository.js';
import type { EpisodeRepository } from '../memory/repositories/episode-repository.js';
import type { ToolRunRepository } from '../memory/repositories/tool-run-repository.js';
import type { FeishuClient } from '../../extensions/channel-feishu/feishu-client.js';
import type { FeishuRouter } from '../../extensions/channel-feishu/feishu-router.js';
import type { FeishuWSClient } from '../../extensions/channel-feishu/feishu-ws-client.js';
import type { ChatQueue } from '../channel/chat-queue.js';
import type { AgentTool } from '../pi-mono/agent/types.js';
import type { ResolvedSkill } from '../skills/skill-router.js';
import type { CronService } from '../cron/service.js';
import type { CronDeliveryRegistry } from '../cron/delivery-registry.js';
import type { FastifyInstance } from 'fastify';
import type { VisionBridgeConfig } from '../vision-bridge/vision-bridge-types.js';
import type { AgentConfig } from '../agent/config-types.js';
import type { OpenAICompletionsCompat, OpenAIResponsesCompat } from '../pi-mono/ai/types.js';
import type { McpSectionConfig } from '../mcp/types.js';
import type { VoiceConfig } from '../voice/config.js';
import type { ThinkingPolicy } from '../agent/reasoning-levels.js';

// ---------------------------------------------------------------------------
// 1. AppConfig
// ---------------------------------------------------------------------------

export interface CustomModelConfig {
  id: string;
  name: string;
  api: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  /** Supported input modalities. Defaults to ["text"] if not set. */
  input?: ('text' | 'image' | 'video')[];
  cost?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  /** Provider compatibility overrides for OpenAI-compatible custom models. */
  compat?: OpenAICompletionsCompat | OpenAIResponsesCompat;
}

export interface CustomProviderConfig {
  provider: string;
  apiKey: string;
  baseUrl: string;
  models: CustomModelConfig[];
}

/** Shared model config for all memory aux LLM tasks. */
export interface MemoryAuxModels {
  /** Primary model in "provider/model-id" format. */
  primary?: string;
  /** Fallback models tried in order. */
  fallback_models?: string[];
  /**
   * Whether aux calls may think. `off` sends a top-level
   * `thinking: { type: "disabled" }`; `auto` leaves the model's default.
   *
   * Load-bearing rather than cosmetic: reasoning tokens come out of `max_tokens`,
   * and the aux tasks run on budgets sized for the answer alone (query expansion
   * answers in ≤200 tokens), so a thinking model spends the budget deliberating and
   * returns nothing, or returns JSON cut mid-object.
   */
  thinking?: 'auto' | 'off';
  /** Default sampling temperature for aux calls (call sites may override). */
  temperature?: number;
  /**
   * @deprecated Use `thinking: 'off'`. Read as an alias so older `config.yaml`
   * files keep working; nothing writes it any more.
   */
  disableThinking?: boolean;
}

/** v9: Auto context compression configuration. Follows pi coding-agent conventions. */
export interface AutoCompressConfig {
  /** Enable automatic context compression. Default true. */
  enabled: boolean;
  /** Token reserve for the summarization LLM output. Default 16384. */
  reserveTokens: number;
  /** Token budget for recent messages to keep uncompressed. Default 20000. */
  keepRecentTokens: number;
  /** Optional compression model. Falls back to primary model when unset. */
  model?: {
    primary?: string;
    fallback_models?: string[];
  };
}

/** One Feishu/Lark bot account under `channels.feishu.accounts`. */
export interface FeishuAccountConfig {
  id: string;
  /** Display label in the settings/inbox UI. */
  name?: string;
  enabled: boolean;
  appId: string;
  appSecret: string;
  botName: string;
  region: 'feishu' | 'lark';
  verificationToken: string;
  encryptKey: string;
  wsEnabled: boolean;
  allowedUsers: string[];
}

/** One Telegram bot account under `channels.telegram.accounts`. */
export interface TelegramAccountConfig {
  id: string;
  name?: string;
  enabled: boolean;
  botToken: string;
  botName: string;
  mode: 'polling' | 'webhook';
  webhookUrl?: string;
  webhookPort: number;
  webhookSecret?: string;
  allowedUsers: string[];
  allowedGroups: string[];
  proxyUrl?: string;
  streamMode: 'edit' | 'send';
  textLimit: number;
  streamIntervalMs: number;
}

/** One WeChat bot account under `channels.wechat.accounts`. */
export interface WechatAccountConfig {
  id: string;
  name?: string;
  enabled: boolean;
  botToken?: string;
  apiBase: string;
  cursorDir?: string;
  textLimit: number;
  aesKey?: string;
  allowedUsers: string[];
}

/** One QQ bot account under `channels.qq.accounts`. */
export interface QQAccountConfig {
  id: string;
  name?: string;
  enabled: boolean;
  appId: string;
  clientSecret: string;
  sandbox: boolean;
  allowedUsers: string[];
  allowedGroups: string[];
  textLimit: number;
}

export interface AppConfig {
  logging: {
    /** Pino log level: fatal | error | warn | info | debug | trace. Default: info. */
    level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  };
  uiLanguage: 'zh-CN' | 'en';
  /**
   * Stream the model's reasoning text to the WebUI's live activity strip.
   * Default: true. Turning it off leaves the phase strip intact (a timed
   * "thinking" row) — the setting is about the thought text, not about whether
   * the user can see that the agent is working. Distinct from
   * `footer.showReasoning`, which is the reasoning *strength* (自动→高).
   */
  showReasoning: boolean;
  /**
   * Start the running turn's work strip expanded. Default: true. Off keeps the
   * strip to its one-line header while the turn runs — that header still names
   * the running step (tool name + argument snippet, or the skill), so a folded
   * strip never looks like a stalled turn. Either way the turn's work is folded
   * into the collapsed summary row once it ends.
   */
  expandWorkTrace: boolean;
  feishu: {
    /** When false, the Feishu channel is disabled even if credentials are configured. Default: true. */
    enabled: boolean;
    appId: string;
    appSecret: string;
    /** Custom bot display name. Applied during QR registration (app_name) and on config save. */
    botName: string;
    verificationToken: string;
    encryptKey: string;
    wsEnabled: boolean;
    /** Region: 'feishu' for domestic (open.feishu.cn), 'lark' for international (open.larksuite.com). */
    region: 'feishu' | 'lark';
    /** Access control: only these sender open_ids may interact with the bot.
     *  Empty list = allow all. Also serves as the admin list for privileged
     *  slash commands (e.g. /permission). Mirrors Telegram/WeChat/QQ. */
    allowedUsers: string[];
    /** Show 🔧 tool lines inside replies. Default: true. The WebUI ignores it. */
    showToolCalls: boolean;
    /** Show ⚡️ skill lines inside replies. Default: true. The WebUI ignores it. */
    showSkillCalls: boolean;
    /** Multiple bot accounts; absent = legacy single-account fields above. */
    accounts?: FeishuAccountConfig[];
  };
  piAi: {
    provider: string;
    model: string;
    reasoningModel: string;
    apiKey: string;
    baseUrl?: string;
  };
  /** Custom provider definitions from custom_providers.yaml. */
  customProviders?: CustomProviderConfig[];
  /** Per-provider API keys, base URLs and (Cloudflare) account ids keyed by provider name (e.g. "deepseek", "xiaomi"). */
  providerKeys: Record<string, { apiKey?: string; baseUrl?: string; accountId?: string }>;
  /** Fallback models tried in order when the primary model fails. Format: "provider/model-id" */
  fallbackModels: string[];
  /** Default thinking policy applied when not specified per-model: a concrete
   *  level, or `auto` (resolved per turn by reasoning-policy.ts). */
  defaultReasoningLevel?: ThinkingPolicy;
  /** Vision bridge: analyze images via a vision-capable model before sending to text-only models. */
  /** @deprecated — moved to multimodal.image.bridge */
  visionBridge?: VisionBridgeConfig;
  embedding: {
    baseUrl: string;
    apiKey: string;
    model: string;
    dimension: number;
    /** Max chars per embedding input; longer text is truncated. Default 8000. */
    maxInputChars: number;
  };
  database: {
    path: string;
  };
  rateLimit: {
    webhookMaxRequests: number;
    webhookWindowMs: number;
  };
  tools: {
    shellEnabled: boolean;
    defaultTimeoutMs: number;
    maxOutputLength: number;
    /** P4: per-turn intent narrowing ('off' disables; 'auto' narrows on confident match). Optional in hand-written scopes; config loader always populates it. */
    intentNarrowing?: 'off' | 'auto';
    /** Include skills/tools catalog layers in the system prompt (disable for providers without prompt caching). */
    systemPromptCatalogs: boolean;
    /** v2: Execution mode. Maps old strict->safe, balanced->balanced, relaxed->trusted. */
    shellExecMode: ExecMode;
    /** v2: Argument-aware allowlist. Format: "program" or "program:subcommand". */
    shellAllowlist: string[];
    /** @deprecated Use shellExecMode instead. */
    shellApprovalMode: 'strict' | 'balanced' | 'relaxed';
    /** @deprecated Use shellAllowlist instead. */
    shellApprovalWhitelist: string[];
    shellApprovalTimeoutSec: number;
    shellApprovalTimeoutAction: 'deny' | 'allow';
    fileRead: {
      allowedRoots: string[];
      deniedPatterns: string[];
    };
  };
  memory: {
    autoRecall: boolean;
    /** "first" = only on first message per session, "every" = before every LLM call. */
    autoRecallFrequency?: 'first' | 'every';
    autoCapture: boolean;
    recallTopK: number;
    /** Minimum retrieval score. Default 0.01 (RRF-scale). */
    recallMinScore: number;
    /**
     * Write-side capture quality (plan §3.2/§3.3): one switch for the shape gate,
     * the durability check and the `memory.worth` judgment. `durable_only: false`
     * restores the pre-plan behavior (every summarizer candidate is written).
     */
    capture: {
      durable_only: boolean;
    };
    summarizeInterval: number;
    outputLanguage: string;
    /** Temporal decay half-life in days. 0 = disabled. */
    decayHalfLifeDays: number;
    /** Max entries in embedding cache (SQLite table). */
    embeddingCacheMaxEntries: number;
    /** Timeout for a single query embedding call before retrieval falls back to text/terms. */
    queryEmbeddingTimeoutMs: number;
    /** Intent-aware query planner (commonality/attribute coverage retrieval). */
    queryPlanner: {
      enabled: boolean;
      commonalityCoverage: boolean;
      speakerBoost: number;
      perSlotFloor: number;
      maxEntities: number;
      llm: { enabled: boolean };
    };
    /** Recall-depth knobs; larger surfaces weak-margin hits before rerank. */
    recall: {
      prefilterMultiplier: number;
      prefilterMin: number;
      mergeCandidateMultiplier: number;
      /** Per-memory recall char cap (0 = disabled). Default 800. */
      maxCharsPerMemory: number;
      /** Total recall char budget across the recalled set (0 = disabled). Default 2000. */
      maxTotalRecallChars: number;
      /**
       * Score factor for a `scope: 'session'` memory belonging to a *different*
       * session than the one being recalled for (0–1). 1 = no re-weighting,
       * i.e. the pre-S8 ranking.
       */
      crossSessionWeight: number;
    };
    /** Score-gated LLM query expansion (opt-in; uses memory_aux_models). */
    expansion: {
      enabled: boolean;
      minQueryLength: number;
      minScoreTrigger: number;
      maxVariants: number;
    };
    hygiene: {
      enabled: boolean;
      retentionDays: number;
    };
    embeddingCircuitBreaker: {
      failureThreshold: number;
      cooldownSec: number;
    };
    offloading?: {
      enabled: boolean;
      maxRefsInContext: number;
      preserveInMessages: number;
      refDir: string;
      retentionDays: number;
    };
    autoCompress?: AutoCompressConfig;
    persona?: {
      enabled: boolean;
      distillThreshold: number;
      minDistillIntervalHours: number;
    };
    mermaidCanvas?: {
      enabled: boolean;
      injectFormat: 'summary' | 'full';
      phaseTagging: 'auto' | 'llm' | 'off';
      maxNodesInContext: number;
    };
    sceneClustering?: {
      enabled: boolean;
      windowDays: number;
      minMemories: number;
      /** Per-scene-document byte ceiling; 0 = unlimited. */
      maxFileBytes: number;
    };
    /**
     * Provenance backfill (`provenance_backfill`). Inner keys are snake_case on
     * purpose, matching `memory.provenance_backfill` in config.yaml and the
     * block the loader passes through.
     */
    provenanceBackfill?: {
      /** Off switch: false = the job reports `skipped` and writes nothing. */
      enabled: boolean;
      /** Hard cap on memories probed per maintenance run. */
      max_memories_per_run: number;
    };
    maintenance?: {
      enabled: boolean;
      intervalMs: number;
      jobs: {
        memory_hygiene: boolean;
        embedding_backfill: boolean;
        terms_backfill: boolean;
        embedding_cache_trim: boolean;
        /** Content-matched source messages (`memory.provenance_backfill`). */
        provenance_backfill: boolean;
        persona_consistency: boolean;
        offload_hygiene: boolean;
        scene_cluster: boolean;
        memory_doctor: boolean;
        /** Deletes `maintenance_runs` rows older than 90 days. */
        maintenance_history_prune: boolean;
      };
    };
    dreamCycle?: {
      enabled: boolean;
      timezone: string;
      hour: number;
      minute: number;
      windowGraceMinutes: number;
      phaseTimeoutMs: number;
      synthesizeBatchSize: number;
      /** ScopeKeys clustered per sceneCluster phase; 0 = no cap. */
      sceneClusterBatchSize: number;
      /** Catch-up run on startup when the last run is >24h old. */
      catchUpOnStart: boolean;
    };
  };
  cron: {
    enabled: boolean;
    tickIntervalMs: number;
    dataDir: string;
    executionTimeoutMs: number;
    maxConcurrency?: number;
  };
  webSearch: {
    providerOrder: string[];
    tavilyApiKey?: string;
    exaApiKey?: string;
    baiduApiKey?: string;
    anysearchApiKey?: string;
    searchTimeoutMs: number;
    maxResults: number;
  };
  extensions: {
    directory: string;
  };
  telegram?: {
    /** When false, the Telegram channel is disabled even if a bot token is configured. Default: false. */
    enabled: boolean;
    showToolCalls?: boolean;
    showSkillCalls?: boolean;
    /** Multiple bot accounts; absent = legacy single-account fields. */
    accounts?: TelegramAccountConfig[];
    botToken: string;
    /** Custom bot display name. Applied via Telegram Bot API setMyName on config save. */
    botName: string;
    mode: 'polling' | 'webhook';
    webhookUrl?: string;
    webhookPort: number;
    webhookSecret?: string;
    allowedUsers: string[];
    allowedGroups: string[];
    proxyUrl?: string;
    streamMode: 'edit' | 'send';
    textLimit: number;
    streamIntervalMs: number;
  };
  wechat?: {
    enabled: boolean;
    showToolCalls?: boolean;
    showSkillCalls?: boolean;
    /** Multiple bot accounts; absent = legacy single-account fields. */
    accounts?: WechatAccountConfig[];
    botToken?: string;
    apiBase: string;
    cursorDir: string;
    textLimit: number;
    aesKey?: string;
    allowedUsers: string[];
  };
  qq?: {
    enabled: boolean;
    showToolCalls?: boolean;
    showSkillCalls?: boolean;
    /** Multiple bot accounts; absent = legacy single-account fields. */
    accounts?: QQAccountConfig[];
    appId: string;
    clientSecret: string;
    sandbox: boolean;
    allowedUsers: string[];
    allowedGroups: string[];
    textLimit: number;
  };
  /** Shared model config for all memory background LLM tasks. */
  memoryAuxModels?: MemoryAuxModels;
  /** Agent definitions. When loaded from config.yaml, this replaces agents.yaml. */
  agents?: AgentConfig[];
  /** Computer Use: remote/local desktop control. */
  computerUse?: ComputerUseConfig;
  /**
   * MCP servers (MyDocs/MCP_INTEGRATION_DESIGN.md §5). Absent when `config.yaml`
   * has no `mcp:` section, which leaves MCP entirely inert.
   */
  mcp?: McpSectionConfig;
  /**
   * Jev judgment kernel section (MyDocs/JEV_JUDGE_KERNEL_PLAN.md §8.1). The
   * zod schema lives in src/app/config.ts (`judgeSectionSchema`); the shape
   * is mirrored in src/judge/types.ts (`JudgeSectionConfig`). Absent when
   * `config.yaml` has no `judge:` section.
   */
  judge?: import('../judge/types.js').JudgeSectionConfig;
  /**
   * 归档 housekeeping. Absent when `config.yaml` has no `archive:` section, which
   * leaves auto-archive off. The zod schema lives in src/app/config.ts
   * (`archiveSectionSchema`).
   */
  archive?: ArchiveSectionConfig;
  /**
   * Realtime voice dialogue (MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.8).
   * Absent when `config.yaml` has no `voice:` section, which keeps the voice
   * gateway inert (no provider connections/cache; `/api/voice/status` answers
   * disabled and `/ws/voice` rejects). The zod schema lives in
   * `src/voice/config.ts` and is wired into `src/app/config.ts`.
   */
  voice?: VoiceConfig;
  /**
   * Bot layer (MyDocs/BOT_FEATURE_PLAN.md §5.1, §17.1). Absent when
   * `config.yaml` has no `bots:` section, which means the layer does not exist:
   * no router, no worker plane, no table reads. The zod schema lives in
   * src/app/config.ts (`botsSectionSchema`).
   */
  bots?: BotsSectionConfig;
  /**
   * The remote execution hosts `bots:` may dispatch to (§5.1). Absent when
   * `config.yaml` has no `workers:` section; a bot that names a worker in that
   * case fails config validation instead of dispatching nowhere.
   */
  workers?: WorkerConfig[];
  /**
   * Notes (MyDocs/NOTES_LAYER_PLAN.md §9). Inferred from `notesSectionSchema`,
   * always present, and `enabled` is false
   * when `config.yaml` has no `notes:` section so an upgrade does not silently
   * switch the layer on.
   */
  notes: import('./config.js').NotesSectionConfig;
  /**
   * Episodic retrieval over `messages` (same plan section). Inferred from
   * `conversationSearchSectionSchema`; always present, and `enabled` is false
   * when `config.yaml` has no `conversation_search:` section.
   */
  conversationSearch: import('./config.js').ConversationSearchSectionConfig;
  /** Footer display options. Applies to all channels. */
  footer: FooterConfig;

  // -------------------------------------------------------------------------
  // v4 configuration sections (all optional, backward-compatible)
  // -------------------------------------------------------------------------

  /** v4: Unified policy center configuration. */
  policy?: {
    mode?: 'bypass' | 'safe' | 'balanced' | 'permissive';
    path?: {
      readRoots?: string[];
      writeRoots?: string[];
      deniedPatterns?: string[];
    };
    approval?: {
      timeoutSec?: number;
      timeoutAction?: 'deny' | 'allow';
    };
  };
  /** v4: Orchestrator configuration. */
  orchestrator?: {
    enabled?: boolean;
    inheritApprovals?: boolean;
    inheritAppApprovals?: boolean;
  };
  /** v7: Agent Team mode global configuration. */
  smart_agent_team: SmartAgentTeamConfig;
  /** P1 M6: Agent runtime reliability knobs (turn-level watchdog). */
  agent?: AgentRuntimeConfig;
  /** v4: Multimodal runtime configuration. */
  multimodal?: {
    enabled?: boolean;
    attachments?: {
      cacheDir?: string;
      autoParseImages?: boolean;
      autoParseDocuments?: boolean;
      autoTranscribeAudio?: boolean;
    };
    /** v4 Phase 4: Image handling configuration. */
    image?: {
      /** Image processing mode:
       *   "native_first" — pass images to the model natively if it supports them (default)
       *   "bridge_only"  — always bridge images to text via VisionBridge
       *   "native_only"  — always pass images natively, never bridge
       */
      mode?: 'native_first' | 'bridge_only' | 'native_only';
      /** Vision bridge configuration (merged from visionBridge). */
      bridge?: {
        enabled?: boolean;
        modelRef?: string;
        apiKey?: string;
        baseUrl?: string;
        timeoutMs?: number;
        maxNoteChars?: number;
        maxCacheEntries?: number;
      };
    };
    /** v4: Image generation configuration. */
    imageGeneration?: {
      enabled: boolean;
      modelRef?: string;
      outputDir: string;
      maxPromptChars: number;
    };
    /** v4: Video generation configuration. */
    videoGeneration?: {
      enabled: boolean;
      modelRef?: string;
      outputDir: string;
      maxPromptChars: number;
      defaultSeconds?: string;
      defaultSize?: string;
      /** Default generation mode for V2.0 providers (ti2vid or keyframes). */
      defaultMode?: 'ti2vid' | 'keyframes';
      /** Default output height in pixels. */
      defaultHeight?: number;
      /** Default output width in pixels. */
      defaultWidth?: number;
      /** Default frame rate in FPS. */
      defaultFrameRate?: number;
    };
    /** v5 P2: Speech-to-text configuration. */
    stt?: {
      enabled?: boolean;
      language?: string;
      autoTranscribe?: boolean;
      maxFileSizeMb?: number;
      /** Providers in priority order (fallback chain). */
      providers?: Array<{
        id: string;
        apiKey?: string;
        baseUrl?: string;
        model?: string;
        endpoint?: string;
        requestType?: 'multipart' | 'json';
        audioFieldName?: string;
        languageFieldName?: string;
        responseTextField?: string;
        extraFields?: Record<string, string>;
        authPrefix?: string;
      }>;
    };
  };
  /** v4: Remote trigger targets for the remote_trigger tool. */
  remoteTriggers?: {
    targets?: Array<{
      id: string;
      name: string;
      url: string;
      method: 'POST' | 'PUT';
      headers?: Record<string, string>;
    }>;
  };
  /** v12: Tool Search — progressive tool disclosure. */
  toolSearch?: {
    enabled: 'auto' | 'on' | 'off';
    thresholdPct: number;
    searchDefaultLimit: number;
    maxSearchLimit: number;
    /**
     * Judge-assisted preselection of deferred tools (off | on | auto).
     * Optional so configs written before the knob existed stay valid; the
     * loader reads an absent value as `off`.
     */
    preselect?: 'off' | 'on' | 'auto';
  };
  /** Performance tuning knobs for concurrency and parallelism. */
  performance?: PerformanceConfig;
  /** Whether the first-run setup wizard has been completed. */
  setupWizardDone?: boolean;
  /** Interactive Self-Harness: automatic failure analysis and harness optimization. */
  harness?: import('../harness/types.js').HarnessConfig;
}

// ---------------------------------------------------------------------------
// Agent Team configuration (v7)
// ---------------------------------------------------------------------------

export interface SmartAgentTeamConfig {
  enabled: boolean;
  max_children: number;
  /** P1 M5: wall-clock cap for a single spawned child agent, in seconds. */
  child_timeout_sec: number;
  /** P1 M5: grace period (ms) to wait for an aborted child to unwind before
   *  abandoning the wait — a child stuck in a hung tool must not hang the parent. */
  child_settle_timeout_ms: number;
}

// ---------------------------------------------------------------------------
// Agent runtime configuration (P1 M6)
// ---------------------------------------------------------------------------

export interface AgentRuntimeConfig {
  /** Wall-clock cap for a single agent turn, in seconds. 0 disables the watchdog. */
  turn_timeout_sec: number;
  /** Maximum retry attempts for transient provider/transport errors (0 disables). */
  max_retries: number;
  /** Soft cap on tool-calling rounds per turn (0 disables). */
  max_tool_cycles: number;
  /** HTTP-level first-response timeout for LLM requests in ms (0 disables). */
  request_timeout_ms: number;
  /**
   * Mid-stream idle timeout in ms: a provider stream that sends nothing for
   * this long is aborted and retried/failed over (0 disables).
   */
  stream_idle_timeout_ms: number;
}

// ---------------------------------------------------------------------------
// Computer Use configuration
// ---------------------------------------------------------------------------

export interface ComputerUseSshConfig {
  host: string;
  user: string;
  keyPath: string;
  port: number;
  jumpHost: string;
  display: string;
  hostKeyChecking?: 'accept-new' | 'strict';
  knownHostsPath?: string;
  /** Target OS of the SSH host (linux | darwin | windows). */
  platform?: string;
}

export interface ComputerUseWindowsHelperConfig {
  /** HTTP base URL of the Session-1 Windows helper. */
  url: string;
  /** Bearer token configured on the helper. */
  token?: string;
}

export interface ComputerUseNodeConfig {
  url: string;
  /** mimic 认证 token(经 x-mimic-token 头发送)。可选。 */
  token?: string;
  /** adb 电源/锁屏管理(唤醒/常亮/恢复)。可选,默认不启用。 */
  adb?: {
    /** adb 命令或绝对路径,默认 'adb' */
    path: string;
    /** 多设备时的序列号 */
    serial?: string;
    /** 操作前唤醒/常亮,完成后恢复。默认 false。 */
    manageScreen: boolean;
  };
}

export interface ComputerUseDeviceConfig {
  platform?: string;
  provider?: 'auto' | 'ssh' | 'local' | 'node' | 'windows-helper' | 'windows:helper';
  label?: string;
  aliases?: string[];
  allowedApps?: string[];
  allowed_apps?: string[];
  enabled?: boolean;
  /** Flat connection fields, used by the single-protocol device shape. */
  url?: string;
  token?: string;
  host?: string;
  user?: string;
  keyPath?: string;
  key_path?: string;
  port?: number;
  jumpHost?: string;
  jump_host?: string;
  display?: string;
  hostKeyChecking?: 'accept-new' | 'strict';
  knownHostsPath?: string;
  /** Windows user-activity guard overrides for this device; they take
   *  precedence over `computer_use.user_active_wait_ms` (default 2000). */
  userActiveWaitMs?: number;
  user_active_wait_ms?: number;
  /** User-activity threshold (ms) for this device; 0 disables the guard. */
  userActiveMs?: number;
  user_active_ms?: number;
  adb?: { path: string; serial?: string; manageScreen: boolean };
  ssh?: ComputerUseSshConfig;
  node?: ComputerUseNodeConfig;
  windowsHelper?: ComputerUseWindowsHelperConfig;
}

export type ComputerUseFocusFallbackPolicy = 'require_approval' | 'allow';
export type ComputerUseFocusFallbackPolicyInput =
  ComputerUseFocusFallbackPolicy | 'allow_without_approval';

export interface ComputerUseConfig {
  enabled: boolean;
  allowedApps: string[];
  allowedAgents?: string[];
  approvalWhitelist: string[];
  /**
   * How to handle an action that has to take foreground/focus or use physical
   * input. `require_approval` adds an explicit approval gate; `allow` (the
   * default) skips only that extra focus-fallback gate (normal Computer
   * Use/tool policy still applies).
   */
  focusFallbackPolicy?: ComputerUseFocusFallbackPolicyInput;
  /** How long a retained element ref stays resolvable (seconds, default 900). */
  refTtlSeconds?: number;
  /** Capture a post-action witness readback to verify the change (default true). */
  witnessEnabled?: boolean;
  /** Element page size for view_screen when the caller omits max_elements. */
  defaultMaxElements?: number;
  /** UIA connection timeout (ms) for the Windows helper. */
  uiaConnectTimeoutMs?: number;
  /** UIA transaction timeout (ms) for the Windows helper. */
  uiaTransactionTimeoutMs?: number;
  /** Bounded wait (ms) for the user to go idle before a foreground input
   *  (0 = check once and refuse when active). Default 2000. */
  userActiveWaitMs?: number;
  /** Named machines; protocol is a per-device implementation detail. */
  devices?: Record<string, ComputerUseDeviceConfig>;
  /** Device used when a tool call does not name one. */
  defaultDevice?: string;
}

// ---------------------------------------------------------------------------
// 归档 housekeeping configuration
// ---------------------------------------------------------------------------

/**
 * Auto-archive: a maintenance job flags conversations whose last activity is
 * older than `days`. Archiving is list-visibility only, so this can never make
 * the agent forget a conversation — it only moves it to the 归档 shelf.
 */
export interface ArchiveSectionConfig {
  auto: {
    enabled: boolean;
    /** Days since last activity (not since creation). */
    days: number;
  };
}

// ---------------------------------------------------------------------------
// Bots + workers (MyDocs/BOT_FEATURE_PLAN.md §5.1)
// ---------------------------------------------------------------------------

/**
 * One chat a bot answers on. Lands as one `bot_bindings` row, and the pair is
 * matched exactly at message time (§9.2) — `webui` is the only channel whose
 * `chat` may be the `*` wildcard.
 *
 * The channel set is the same one `bot_bindings.channel` accepts; a channel the
 * deployment has not configured is a config error rather than a dead binding.
 */
export interface BotChannelConfig {
  /** Base channel type, or an account-scoped key (`telegram:<accountId>`). */
  channel: string;
  /** Platform chat id (`oc_…`, `group_…`), or `*` on `webui`. */
  chat: string;
}

/**
 * The bot's dispatch budget (§15.4). None of this is an approval prompt: the
 * `max_*` knobs are circuit breakers that stop and report. Tool approval is
 * the global `policy.mode` gate's business, not a bot-level setting.
 */
export interface BotPolicyConfig {
  /**
   * Tool names this bot may never call (checked before every other policy
   * rule, and removed from the turn's tool list). `deny_tools: [shell]` makes
   * the worker plane the only path; denying a `worker_*` tool parks dispatch.
   */
  deny_tools: string[];
  max_concurrency: number;
  max_jobs_per_hour: number;
  max_wall_clock_ms: number;
  /** Silence budget before a dispatched job is killed as stuck; 0 disables. */
  first_output_timeout_ms: number;
  /** Kill a job as soon as its output shows an authentication failure. */
  abort_on_auth_failure: boolean;
  /** Wake the dispatching session with the result when the job settles. */
  wake_on_completion: boolean;
  /**
   * How long a harness may stay alive after reporting completion (`final`); the
   * job then ends as `success`. 0 disables the watchdog.
   */
  final_grace_ms: number;
  /**
   * May this bot run a command as the worker's administrator?
   *
   * Off by default because it is the one thing in this layer that escapes the
   * user's own token: `worker_exec` with `elevated: true` is executed by the
   * worker's elevation bridge, which runs with an administrator token and cannot
   * show a UAC prompt. Flipping this on is the operator saying "this bot may
   * install system-level software", and it should be one deliberate line — not a
   * default — exactly like the harness sandbox bypass in `oma-runner` (§15.2).
   */
  allow_elevated: boolean;
  max_output_bytes: number;
}

/** One `bots.items[]` entry: identity, the agent it inherits, and its bindings. */
export interface BotConfig {
  id: string;
  name: string;
  /** An `agents:` entry id — persona, model and tool profile are inherited. */
  agent: string;
  /** Appended to the agent's system prompt; never replaces it. */
  persona_append: string;
  channels: BotChannelConfig[];
  /** Memory scope this bot reads and writes, e.g. `bot:dev`. */
  memory_scope: string;
  /** Worker ids this bot may dispatch to; each must exist in `workers:`. */
  workers: string[];
  policy: BotPolicyConfig;
}

/**
 * The `bots:` section. `enabled` defaults to false and an absent section stays
 * undefined, so both "not configured" and "configured but off" leave the
 * normal single-agent path untouched (§17.1).
 */
export interface BotsSectionConfig {
  /** Master switch: false = the layer is not instantiated. */
  enabled: boolean;
  /** Rendered in this order by the WebUI sidebar (§16.2). */
  items: BotConfig[];
}

/**
 * What a worker can run (§7.4).
 *
 * `exec` is not a harness: it is one script, sent on stdin, run by `oma-runner`
 * instead of an agent CLI. It exists for the narrow job an agent CLI is the wrong
 * tool for — a single documented command (`msiexec /i … /qn`) whose output is the
 * answer — and it is the only harness that can carry `elevated`. The script's
 * interpreter is `WorkerConfig.exec_shell` (PowerShell by default).
 */
export type WorkerHarnessId = 'codex' | 'claude' | 'pi' | 'dsh' | 'exec';

/** One `workers[]` entry — a machine reachable over SSH (§5.1). */
export interface WorkerConfig {
  id: string;
  host: string;
  /** sshd's listening port. No 22 default: the reference host listens on 8022 (§1.2). */
  port: number;
  user: string;
  key_path: string;
  host_key_checking: 'accept-new' | 'strict';
  /** Which shell rules and paths apply on the far side (§7.1). */
  os: 'windows' | 'linux' | 'darwin';
  /** Path of `runner.js` on the worker; the protocol is owned by the phone. */
  runner: string;
  /** Interpreter that runs `runner` — `node` rather than PowerShell (§7.1). */
  shell: string;
  /**
   * Interpreter for `exec` scripts (§7.4): `powershell` (default) or `bash`.
   *
   * Kept per worker because it is a property of the machine, not of the job: a
   * Linux host has bash and rarely pwsh, a Windows host has PowerShell and maybe
   * Git Bash, and the elevation bridge is PowerShell-only either way. The WebUI
   * seeds it from `os` and lets the operator override it.
   */
  exec_shell: 'powershell' | 'bash';
  harnesses: WorkerHarnessId[];
  /** cwd allowlist: a job's realpath must sit under one of these roots (§9.5). */
  workspace_roots: string[];
  /**
   * Directory on the worker where `oma-runner` leaves its own copy of a job's
   * output and a terminal-state file (`<jobId>.log`, `<jobId>.json`).
   *
   * This is what makes a job survive the phone: the spill file lives on the phone
   * and stops at the last line it received, while the runner keeps writing here
   * whatever happens to the ssh channel. A restart probes this directory and
   * settles the job with what really happened instead of declaring it lost.
   */
  state_dir?: string;
  /**
   * Root of the elevation bridge on the worker (see `scripts/oma-elevated-install.ps1`).
   *
   * Absent means `worker_exec` cannot ask for elevation and says so, rather than
   * dispatching something that would fail on a UAC prompt nobody is watching.
   */
  elevated_root?: string;
}

// ---------------------------------------------------------------------------
// Footer display configuration
// ---------------------------------------------------------------------------

export interface FooterConfig {
  /** Show agent name in footer. Default: true. */
  showAgentName: boolean;
  /** Show model (provider/model-id) in footer. Default: true. */
  showModel: boolean;
  /** Show "Completed" status in footer (live messages). Default: true. */
  showCompleted: boolean;
  /** Show elapsed time in footer (live messages). Default: true. */
  showElapsed: boolean;
  /** Show token usage in footer. Default: true. */
  showUsage?: boolean;
  /** Show prompt cache hit rate in footer. Default: true. */
  showCacheHitRate?: boolean;
  /**
   * Show the turn's reasoning strength in footer. Default: false.
   *
   * A turn's strength is a *policy* (`auto` or a concrete level) resolved to a
   * concrete level by reasoning-policy.ts, so an `auto` turn shows what the
   * gateway actually picked (`自动→高`). `off` is shown too — the footer then
   * reads `关闭`, which is the only place a user can confirm reasoning stayed
   * off on a model that supports it.
   */
  showReasoning?: boolean;
}

// ---------------------------------------------------------------------------
// Performance tuning configuration
// ---------------------------------------------------------------------------

export interface PerformanceConfig {
  /** Max concurrency for embedding API calls (memory retrieval). Default 8. */
  embeddingApiConcurrency?: number;
  /** Max concurrency for LLM API calls (query expansion, etc.). Default 4. */
  llmApiConcurrency?: number;
  /** Max concurrency for database queries. Default 16. */
  dbQueryConcurrency?: number;
}

// ---------------------------------------------------------------------------
// 2. ApprovalGate and related types
// ---------------------------------------------------------------------------

export type PatternType = 'exact' | 'prefix' | 'program' | 'regex';
export type PolicyEffect = 'allow' | 'deny' | 'require_approval';
export type ShellApprovalMode = 'strict' | 'balanced' | 'relaxed';

/** v2: Execution mode replacing shellApprovalMode. */
export type ExecMode = 'safe' | 'balanced' | 'trusted';

/** v2: Tool profile for first-layer tool gating (capability domain, not a ladder). */
export type ToolProfileId = 'restricted' | 'standard' | 'full';

/** v2: Hardline blocklist entry — always blocked, no exceptions. */
export interface HardlinePatternEntry {
  pattern: string;
  type: 'exact' | 'prefix' | 'program' | 'regex';
  description: string;
}

/** v2: Result of hardline blocklist check. */
export type HardlineCheckResult =
  { blocked: true; pattern: string; description: string } | { blocked: false };

/** v2: Dangerous command pattern for detection. */
export interface DangerousPatternEntry {
  category: string;
  pattern: string;
  description: string;
}

/** v2: Per-program safe/warn/denied subcommand classification. */
export interface ProgramPolicy {
  safe: string[];
  warn: string[];
  denied: string[];
  ref?: string;
}

/** v2: Result of command classification against SAFE_SUBSETS. */
export interface CommandClassification {
  program: string;
  subcommandLabel: string;
  level: 'safe' | 'warn' | 'denied' | 'unknown';
}

export type ApprovalDecisionType =
  'approve_once' | 'approve_session' | 'approve_always' | 'reject_once' | 'reject_always';
export type ApprovalDecision = 'approved' | 'rejected' | 'requires_approval';

export interface NormalizedShellCommand {
  raw: string;
  normalized: string;
  program: string;
  args: string[];
  containsSecrets: boolean;
}

export interface ApprovalRequest {
  kind: 'tool' | 'shell';
  toolName?: string;
  command?: NormalizedShellCommand;
  sessionKey: string;
  scope: 'global' | 'agent' | 'skill' | 'session';
  scopeKey?: string;
}

export interface ApprovalPolicy {
  id: string;
  scope: string;
  scopeKey: string;
  targetKind: string;
  patternType: PatternType;
  pattern: string;
  effect: PolicyEffect;
}

export interface ApprovalGate {
  evaluate(request: ApprovalRequest): Promise<ApprovalDecision>;
  /** Reason set by the last evaluation when it returns requires_approval. */
  lastRejectReason?: string;
  recordDecision(
    requestId: string,
    decision: ApprovalDecisionType,
    command?: string,
    sessionKey?: string,
    targetKind?: 'shell' | 'tool',
  ): Promise<void>;
  getPolicy(scope: string, target: string): Promise<ApprovalPolicy | null>;
  createPolicy?(input: {
    id: string;
    scope: string;
    scopeKey: string;
    targetKind: string;
    patternType: PatternType;
    pattern: string;
    effect: PolicyEffect;
  }): void;
}

// ---------------------------------------------------------------------------
// 3. ToolRegistry
// ---------------------------------------------------------------------------

export interface ToolRegistry {
  register(tool: AgentTool<any>): void;
  get(name: string): AgentTool<any> | undefined;
  list(): AgentTool<any>[];
  listAsAgentTools(): AgentTool<any>[];
  has(name: string): boolean;
  unregister(name: string): void;
  names(): string[];
}

// ---------------------------------------------------------------------------
// 4. MemoryStore and related types
// ---------------------------------------------------------------------------

export type MemoryScope = 'user' | 'chat' | 'session' | 'skill';
export type MemoryKind = 'preference' | 'fact' | 'task' | 'device_state' | 'summary';
export type RetrievalSource = 'vector' | 'text' | 'fallback' | 'cosine';

export interface MemoryRecord {
  scope: MemoryScope;
  scopeKey: string;
  kind: MemoryKind;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface RetrievalResult {
  record: MemoryRecord;
  score: number;
  source: RetrievalSource;
}

export interface MemoryStore {
  write(record: MemoryRecord, generateEmbedding?: boolean): Promise<void>;
  writeBatch(records: MemoryRecord[]): Promise<void>;
  retrieve(query: string, queryEmbedding?: Float32Array): Promise<RetrievalResult[]>;
  summarizeSession(sessionKey: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// 5. SkillRegistry and related types
// ---------------------------------------------------------------------------

export interface SkillDependencies {
  /** IDs of other skills this skill depends on */
  skills?: string[];
  /** Names of tools that must be available */
  tools?: string[];
  /** Minimum system/engine version required (semver string) */
  minVersion?: string;
}

export interface SkillManifest {
  id: string;
  name: string;
  description: string;
  version: string;
  triggers: string[];
  priority: number;
  enabled: boolean;
  author?: string;
  tags?: string[];
  /** Dependencies this skill requires to function properly */
  dependencies?: SkillDependencies;
  /** IDs of skills this skill conflicts with */
  conflicts?: string[];
}

export interface ApprovalOverride {
  targetKind: 'tool' | 'shell';
  patternType: PatternType;
  pattern: string;
  effect: PolicyEffect;
}

export interface ToolsConfig {
  allowedTools: string[];
  deniedTools?: string[];
  toolConfigs?: Record<string, unknown>;
}

export interface SkillMemoryScope {
  type: 'session' | 'user' | 'global';
  key?: string;
  readPolicy: 'always' | 'on_demand' | 'never';
  writePolicy: 'always' | 'on_demand' | 'never';
}

export interface SkillMemoryPolicy {
  scopes: SkillMemoryScope[];
  captureEnabled?: boolean;
  recallEnabled?: boolean;
}

export interface LoadedSkill {
  manifest: SkillManifest;
  promptContent: string;
  tools: ToolsConfig;
  memoryPolicy: SkillMemoryPolicy;
  path: string;
}

export interface CompiledSkillContext {
  allowedTools: string[];
  deniedTools: string[];
  promptContent: string;
  memoryScopes: SkillMemoryScope[];
  approvalOverrides: Record<string, ApprovalOverride>;
}

export interface SkillRouterOptions {
  explicitIds?: string[];
  allowMerge?: boolean;
}

export interface SkillRegistry {
  load(dirPath: string): Promise<void>;
  resolve(message: string): ResolvedSkill[];
  compile(resolved: ResolvedSkill[]): CompiledSkillContext;
  getSkillById(id: string): LoadedSkill | undefined;
  getSkills(): LoadedSkill[];
  isLoaded(): boolean;
}

// ---------------------------------------------------------------------------
// 6. ReplyDispatcher
// ---------------------------------------------------------------------------

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  /** Prompt cache hit rate, 0..1. Undefined when provider exposes no cache stats. */
  cacheHitRate?: number;
}

/**
 * What the agent is doing inside a turn, for live streaming surfaces.
 *
 * A phase is state, not a progress event: `reasoning` covers the model's
 * thinking before (and between) tool rounds, `composing` is answer text
 * streaming, `tool` is a tool executing. The WebUI renders it as a running
 * activity strip — for a tool, that strip is where the call appears at all:
 * the transcript itself carries no tool cards, live or settled.
 */
export type TurnPhase = 'reasoning' | 'composing' | 'tool';

/**
 * One system-injected guard notice, as a live surface sees it (OhMyAgent).
 *
 * `id` is the identity the persisted trace note carries too: a WebUI client can
 * merge the live card and the row it becomes by id instead of by wording.
 */
export interface GuardNotice {
  id: string;
  /** `budget_warning` | `budget_halt` | `repeat_failure` | `repeat_success` | `job_result`. */
  kind: string;
  /** Model-facing wording (tooltip / unknown-kind fallback). */
  text: string;
  /** Wall-clock of the job a `job_result` notice reports. */
  elapsedMs?: number;
  /** Verdict of the job a `job_result` notice reports (`success`, `error`, …). */
  status?: string;
}

export interface ReplyDispatcher {
  onStart(): void | Promise<void>;
  onTextDelta(delta: string): void;
  onReasoningDelta(delta: string): void;
  /**
   * Live phase transition (OhMyAgent). Optional — channels without a live
   * activity surface simply skip it. Fired only on transitions, so a consumer
   * can render it as state instead of counting events.
   */
  onPhase?(phase: TurnPhase, meta: { round: number; since: number; toolName?: string }): void;
  /**
   * Partial result of the tool call in flight (OhMyAgent). Optional — only
   * surfaces that show live progress implement it. Fired very frequently for a
   * chatty tool, so a dispatcher must throttle; the payload is the pi-mono
   * `AgentToolResult`, not a digest.
   */
  onToolProgress?(name: string, partial: unknown, toolCallId?: string): void;
  onToolStart(name: string, args: unknown, toolCallId?: string): void;
  onToolEnd(name: string, result: unknown, isError?: boolean, toolCallId?: string): void;
  /** Update the model name for footer display (for fallback tracking). */
  setModel(model: string): void;
  /** Update the agent name for footer display. */
  setAgentName(name: string): void;
  /**
   * Report the turn's reasoning strength for footer display (OhMyAgent).
   * Optional — channels without a footer surface simply skip it.
   * `policy` is what the turn asked for (`auto` or a concrete level), `level`
   * is what it actually runs at.
   */
  setReasoningStrength?(strength: { policy: string; level: string }): void;
  /** Skill activation, rendered as a step of the turn's work summary. */
  onSkillActivated?(skillName: string): void;
  /**
   * A guard notice entered the model's context (OhMyAgent). Optional — only
   * surfaces that render trace notes implement it. Fired when the message is
   * consumed by the loop, not when it is queued, so a live card never claims
   * something the model has not read yet.
   */
  onGuardNotice?(notice: GuardNotice): void;
  /**
   * Stream retry/fallback progress (OhMyAgent). Optional — channels without a
   * transient status surface simply skip implementation. Fired when a model
   * attempt fails and the loop retries it or moves to the next fallback model.
   */
  onStreamRetry?(info: {
    scope: 'retry' | 'fallback';
    failedModel: string;
    model: string;
    attempt: number;
    maxRetries: number;
    delayMs: number;
    /** Server-side classification (raw provider errors stay in server logs). */
    reason?: 'timeout' | 'rate_limit' | 'transient';
  }): void;
  setApprovalStatus(status: string | null): void;
  setApprovalRecords(
    records: Array<{
      requestId: string;
      command: string;
      risk: 'low' | 'medium' | 'high';
      status: 'pending' | 'approved' | 'rejected';
      decision?: ApprovalDecisionType;
      reason?: string;
      updatedAt: number;
    }>,
    expanded: boolean,
  ): void;
  getReplyMessageId(): string | undefined;
  onComplete(usage?: Usage): void | Promise<void>;
  onError(error: Error): void | Promise<void>;
  /** Called when agent execution is aborted (e.g. via /stop). */
  onAborted(): void | Promise<void>;
  /**
   * Display a harness improvement proposal and request user approval.
   * Optional -- channels that do not support this simply skip implementation.
   * @returns The user decision (plus any user-edited value for "edit"),
   *          or "timeout" if no response within timeoutMs.
   */
  requestHarnessApproval?: (
    prompt: import('../harness/types.js').HarnessImprovementPrompt,
    timeoutMs?: number,
  ) => Promise<import('../harness/types.js').HarnessApprovalResult>;
}

// ---------------------------------------------------------------------------
// 7. FeishuMessageContext
// ---------------------------------------------------------------------------

export interface FeishuMessageContext {
  accountId: string;
  chatId: string;
  threadId?: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  text: string;
  replyToMessageId?: string;
  sessionKey: string;
}

// ---------------------------------------------------------------------------
// 8. AppServices
// ---------------------------------------------------------------------------

/**
 * Central services container assembled by bootstrap().
 *
 * All services are initialized during bootstrap and passed around as a
 * single object so that consumers don't need to know about individual
 * factory functions or construction order.
 */
export interface AppServices {
  // ── Core infra ──
  config: AppConfig;
  logger: Logger;
  db: Database.Database;
  server: FastifyInstance;

  // ── Memory ──
  memoryRetriever: MemoryRetriever;
  memoryWriter: MemoryWriter;
  memorySummarizer: MemorySummarizer;
  /** Nightly maintenance orchestrator — exposed for manual trigger/status. */
  dreamCycle?: DreamCycle;
  sessionRepository: SessionRepository;
  messageRepository: MessageRepository;
  episodeRepository: EpisodeRepository;
  toolRunRepository: ToolRunRepository;
  /**
   * Notes (MyDocs/NOTES_LAYER_PLAN.md). The ONE instance, built by
   * `createNotesServices` when `notes.enabled`: the WebUI routes are its only
   * reader today (no tools, no injection — plan §8). Absent means the layer is
   * off and every consumer must treat a missing service as "no notes API".
   */
  notesService?: import('../notes/service-contract.js').NotesService;

  // ── Agent ──
  agentFactory: AgentFactory;
  agentService: AgentService;
  agentManager: AgentManager;

  // ── Tools ──
  toolRegistry: ToolRegistry;
  /** v4: Tool platform registry (Phase 2+). */
  toolPlatformRegistry?: import('../tools/platform/registry.js').ToolPlatformRegistry;
  /** Desktop Bridge registry for remote tool execution. */
  desktopBridgeRegistry?: import('../agent/desktop-bridge-registry.js').DesktopBridgeRegistry;

  // ── MCP ──
  /**
   * MCP server lifecycle surface. Present only when `config.yaml` has an
   * `mcp:` section; consumers must treat a missing manager as "MCP is off".
   */
  mcpManager?: import('../mcp/types.js').McpManager;
  /**
   * Jev judgment kernel. Present only when `judge.enabled` resolves to a
   * classifier model with a usable provider key; hook points must treat a
   * missing engine as "judge is off".
   */
  judge?: import('../judge/engine.js').JudgeEngine;

  // ── Policy / Approval ──
  approvalGate: ApprovalGate;
  /** v4: Unified policy center (Phase 1+). */
  policyCenter?: import('../policy/policy-center.js').PolicyCenter;

  // ── Skills ──
  skillRegistry: SkillRegistry;
  /** P1-4: Skill metrics service for usage tracking and feedback analysis */
  skillMetricsService?: import('../skills/skill-evolution/skill-metrics.js').SkillMetricsService;
  /**
   * P2-2: Skill improvement proposal generator —— bootstrap 中的共享单例，
   * SQLite 持久化 apply/dismiss 状态，WebUI 各接口复用同一实例。
   */
  proposalGenerator?: import('../skills/skill-evolution/proposal-generator.js').ProposalGenerator;

  // ── Feishu / Channel ──
  /** Undefined when the Feishu channel is disabled or unconfigured. */
  feishuClient: FeishuClient | undefined;
  feishuRouter: FeishuRouter;
  chatQueue: ChatQueue;
  wsClient?: FeishuWSClient;
  channelManager: ChannelManager;
  commandRegistry: CommandRegistry;

  // ── Cron ──
  cronService: CronService;
  cronDeliveryRegistry: CronDeliveryRegistry;

  // ── Extensions ──
  extensionManager: ExtensionManager;

  // ── Cross-cutting (v4+) ──
  computerUseHost?: import('../computer-use/computer-host.js').ComputerUseHost;
  /** v4: Agent orchestrator (Phase 5+). */
  orchestrator?: import('../orchestrator/orchestrator.js').Orchestrator;
  /** v4: External message sender for cross-channel delivery (F3). */
  externalMessageSender?: import('../tools/builtins/tasks/send-message-definition.js').ExternalMessageSender;
  /** Subscription service for OAuth-based provider logins. */
  subscriptionService?: import('./subscription/subscription-service.js').SubscriptionService;
  /** v4: User question store for ask_user_question tool interactive flow. */
  userQuestionStore: import('../agent/user-question-store.js').UserQuestionStore;
  /**
   * Resolve a channel-specific UserQuestionSender.
   * Returns undefined if the channel doesn't support interactive questions.
   */
  getUserQuestionSender?: (
    channel: string,
    chatId: string,
    sessionId?: string,
  ) => import('../agent/user-question-port.js').UserQuestionSender | undefined;
  /** Bot display names resolved from each channel's own platform (inbox labels). */
  botIdentity?: import('../channel/bot-identity.js').BotIdentityRegistry;
  /** Registry for channel UserQuestionSender instances (add/remove senders). */
  userQuestionSenderRegistry?: Map<
    string,
    import('../agent/user-question-port.js').UserQuestionSender
  >;
  /** Registry bridging harness approval prompts (SSE) to the decide endpoint. */
  harnessApprovalRegistry?: Map<
    string,
    (result: import('../harness/types.js').HarnessApprovalResult) => void
  >;
  /**
   * Bot layer (MyDocs/BOT_FEATURE_PLAN.md §17.1). Absent unless
   * `bots.enabled` is true, in which case bootstrap mounts exactly one runtime:
   * the router every agent assembly consults, the one worker plane, and the
   * per-bot `worker_*` tools. Consumers must treat a missing runtime as "the
   * layer does not exist" — the single-agent path is not affected by its absence.
   */
  bots?: import('./composers/bot-runtime.js').BotRuntime;
  /** Self-Harness: automatic failure analysis and harness optimization services. */
  harness?: import('../harness/factory.js').HarnessServices;
  /**
   * Realtime voice gateway (cascade: streaming STT → agent turn → TTS).
   * Present even when `voice:` is absent/disabled, but inert: no provider is
   * connected until `openCall()` passes the live `voice.enabled` check.
   */
  voiceService?: import('../voice/service.js').VoiceService;
}

// ── Domain-specific service subsets (narrower types for consumers) ──

/** Agent-domain: factory, service, and manager. */
export type AgentSubServices = Pick<AppServices, 'agentFactory' | 'agentService' | 'agentManager'>;

/** Memory-domain: retriever, writer, summarizer, and repositories. */
export type MemorySubServices = Pick<
  AppServices,
  | 'memoryRetriever'
  | 'memoryWriter'
  | 'memorySummarizer'
  | 'sessionRepository'
  | 'messageRepository'
  | 'episodeRepository'
  | 'toolRunRepository'
>;

/** Skills-domain: registry, metrics, and proposal generator. */
export type SkillsSubServices = Pick<
  AppServices,
  'skillRegistry' | 'skillMetricsService' | 'proposalGenerator'
>;

/** Policy-domain: approval gate and policy center. */
export type PolicySubServices = Pick<AppServices, 'approvalGate' | 'policyCenter'>;

/** Tool-domain: registries and bridge. */
export type ToolSubServices = Pick<
  AppServices,
  'toolRegistry' | 'toolPlatformRegistry' | 'desktopBridgeRegistry'
>;
