/**
 * Agent Factory
 *
 * Creates Agent instances with the correct model, tools, system prompt,
 * and lifecycle hooks pre-configured. Optionally integrates with the
 * Skills system and the Approval Gate for shell command gating.
 */

import { Agent } from '@earendil-works/pi-agent-core';
import { streamSimple } from '@earendil-works/pi-ai';
import type {
  AppConfig,
  AppServices,
  ApprovalGate,
  ToolRegistry,
  ReplyDispatcher,
  ToolProfileId,
} from '../app/types.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import { getDefaultModel } from '../provider/pi-ai-setup.js';
import { createTransformContext } from './context-transform.js';
import { rememberTurnReasoning } from './reasoning-display.js';
import type { EpisodicContextItem, NotesContextOffer } from './context-transform.js';
import { stripBackReferencePhrases } from './context-transform.js';
import { searchMessages } from '../memory/conversation-search.js';
import { buildFtsQuery } from '../memory/fts-tokenizer.js';
import { channelScopeKey } from '../notes/scope.js';
import type { NoteScopeContext } from '../notes/types.js';
import type { NotesService } from '../notes/service-contract.js';
import type Database from 'better-sqlite3';
import { estimateStaticContextTokens } from './compress.js';
import { convertToLlm } from './convert-to-llm.js';
import type { ApprovalDecisionType } from '../app/types.js';
import type { ApprovalRequestRepository } from '../memory/repositories/approval-request-repository.js';
import type { SessionContextSummaryRepository } from '../memory/repositories/session-context-summary-repository.js';
import type { ApprovalUiPort } from './approval-ui-port.js';
import type { AgentManager } from './agent-manager.js';
import type { ResolvedAgentConfig } from './config-types.js';
import type { ComputerUseHost } from '../computer-use/computer-host.js';
import { activeSkillForSession, activateSkill } from './skill-activator.js';
import { VOICE_REPLY_PROMPT } from '../voice/reply-prompt.js';
import { fieldText } from '../shared/coerce.js';
import { PendingApprovalStore } from './approval-store.js';

import type { PromptManager } from '../prompt/prompt-manager.js';
import type { PromptAssemblyOptions } from '../prompt/types.js';
import { teamModeStore } from './team-mode-store.js';
import {
  turnCounter,
  planOnlyReflection,
  hasSpawnCapability,
  setPendingReflection,
} from './turn-counter.js';
import { isDeferrable } from '../tools/tool-search/classifier.js';
import { estimateTokens, shouldActivate } from '../tools/tool-search/threshold.js';
import { loadConfig as loadToolSearchConfig } from '../tools/tool-search/index.js';
import { createRetryingStreamFn } from './retrying-stream.js';
import { withOpenCodeSessionHeaders } from '../utils/opencode-session.js';
import { createBeforeToolCall, type BeforeToolCallDeps } from './before-tool-call.js';
import type { PolicyCenter } from '../policy/policy-center.js';
import type { AgentPolicyScope } from '../policy/types.js';
import {
  PROFILE_TOOLS,
  STRICT_FORCED_CORE_TOOLS,
  filterDeniedTools,
} from '../policy/tool-visibility.js';
import {
  isMcpToolVisible,
  toMcpVisibilityScope,
  MCP_TOOL_PREFIX,
} from '../policy/mcp-visibility.js';
import type { McpVisibilityConfig } from '../policy/mcp-visibility.js';
import { matchesAnyToolPattern } from '../policy/tool-pattern.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import type { Logger } from 'pino';
import { OffloadStore, resolveOffloadBaseDir } from '../runtime-artifacts/offload-store.js';
import { summarizeToolResult } from '../memory/offload-summarizer.js';

import { MermaidCanvas } from '../runtime-artifacts/mermaid-canvas.js';
import { MermaidPhaseTagger } from '../runtime-artifacts/mermaid-phase-tagger.js';
import { updateMermaidCanvas } from './mermaid-canvas-updater.js';
import { createDistillerLLM } from '../memory/persona-distiller.js';
import type { PersonaStore } from '../memory/persona-store.js';
import type { SummaryLLMConfig } from '../memory/memory-summarizer.js';
import path from 'node:path';
import { SkillComplianceTracker } from '../skills/skill-compliance.js';
import { resolveModel } from './model-resolver.js';
import { assembleAgentTools, shellModeForProfile } from './tool-pipeline.js';
import { attachHeadFingerprint, computeHeadFingerprint, rememberHead } from './cache-head.js';
import { detectIntentDomain, type IntentDomain } from './intent.js';
import { recordToolSurfaceTurn } from './tool-surface-stats.js';
import type { BotResolver, ResolvedBot } from '../channel/bot-router.js';
import { resolveBotMemoryScope } from '../channel/bot-router.js';
import { baseChannel } from '../channel/channel-accounts.js';

// ─── Types ───

// P1-3: Skill compliance tracker (session-scoped violation tracking)
const complianceTracker = new SkillComplianceTracker();
/**
 * Session → compliance reinforcement message pending delivery.
 *
 * Queued by the afterToolCall compliance check; consumed by the turn's
 * transform through `reinforcementProvider` (review 2026-12-07 #P5-2), which
 * renders it into the trailing block instead of the system prompt. Exported so
 * tests can seed/drain the queue without driving a full agent turn.
 *
 * `deliveredAtTurn` records the turn whose requests have already rendered the
 * text: the trailing block is rebuilt per request (unlike the old system-prompt
 * injection, which stayed in the head for the whole turn), so the provider must
 * re-return the text for every build of the consuming turn and expire the entry
 * at the next turn instead of deleting on first read. A mid-turn re-queue
 * overwrites the entry with a fresh one, resetting that span.
 */
export interface ReinforcementEntry {
  text: string;
  deliveredAtTurn?: number;
}

/** Bounded: a session whose reinforcement is never consumed holds one entry. */
const MAX_REINFORCEMENT_SESSIONS = 200;

export const reinforcementMessages = new Map<string, ReinforcementEntry>();

/**
 * The bot's `policy.deny_tools`, read off the row the config sync wrote.
 *
 * Parsed the way every other reader treats `bots.policy_json` (see
 * `bots-routes.ts`): a malformed blob is the empty list, because an
 * experimental layer must never fail a turn. Non-string entries are dropped
 * rather than stringified into a pattern that would silently match nothing.
 */
function parseDeniedTools(policyJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(policyJson);
    if (typeof parsed !== 'object' || parsed === null) return [];
    const raw = (parsed as { deny_tools?: unknown }).deny_tools;
    if (!Array.isArray(raw)) return [];
    return raw.filter((name): name is string => typeof name === 'string' && name.length > 0);
  } catch {
    return [];
  }
}

/**
 * One worker's operational state, folded into the capability block.
 *
 * Deliberately small and coarse: the block is part of the system prompt, so a
 * value that changes every turn would re-bill the whole prompt cache. Status is
 * only shown when it is not `ok`, and ages are bucketed.
 */
export interface WorkerHealthFact {
  status: string;
  lastSeenAt: number | null;
  lastFailure?: { harness: string; status: string; at: number; reason: string };
}

export type WorkerHealthSnapshot = ReadonlyMap<string, WorkerHealthFact>;

/** Coarse age: stable within a bucket, so the prompt does not churn per minute. */
function ageBucket(ms: number): string {
  if (ms < 60_000) return 'just now';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

/** Last meaningful line of a failed job, short enough for one prompt line. */
function failureReason(outputTail: string | null, outputHead: string | null): string {
  const line =
    (outputTail ?? '')
      .split('\n')
      .filter((entry) => entry.trim().length > 0)
      .pop() ??
    (outputHead ?? '')
      .split('\n')
      .filter((entry) => entry.trim().length > 0)
      .pop() ??
    '';
  const compact = line
    .replace(/\s+/g, ' ')
    .trim()
    // A failing CLI often prints the credential it failed with. The prompt is
    // sent to the same provider the job already talked to, but a token has no
    // business being quoted back into a system prompt (or its logs).
    .replace(
      /\b((?:token|password|passwd|secret|api[_-]?key|authorization)\s*[:=]\s*)\S+/gi,
      '$1<redacted>',
    )
    .replace(/\b(Bearer)\s+\S+/gi, '$1 <redacted>');
  return compact.length > 160 ? `${compact.slice(0, 157)}…` : compact;
}

/**
 * The compact capability block a bot turn gets (MyDocs/BOT_FEATURE_PLAN.md
 * §17.2).
 *
 * Production evidence: nothing in a bot turn's prompt named a worker, so the
 * model that had a `shell` tool and a readable SSH key reached the Windows box
 * with `ssh … npm install -g …` — no audit row, no budget, no `/bot kill`. The
 * facts (which workers, which harnesses, where) come from `config.yaml`, the
 * only place they are declared; the rules below are constant, and `health` adds
 * what the last probe and the last failed job know (status, last seen, why it
 * failed) so the model does not rediscover a dead worker by trial and error.
 *
 * Returns `undefined` when the bot lists no workers (a plain answering bot) or
 * when none of the listed ids resolve to a `workers:` entry — an unresolvable
 * id must not advertise a host the plane cannot reach.
 */
function buildWorkerCapabilityBlock(
  config: AppConfig,
  bot: ResolvedBot,
  health?: WorkerHealthSnapshot,
  now = Date.now(),
): string | undefined {
  const botConfig = config.bots?.items?.find((item) => item.id === bot.id);
  if (!botConfig || botConfig.workers.length === 0) return undefined;

  const workersById = new Map((config.workers ?? []).map((worker) => [worker.id, worker]));
  const lines = ['## Worker plane', 'Workers this chat can dispatch to:'];
  for (const id of botConfig.workers) {
    const worker = workersById.get(id);
    if (!worker) continue;
    const harnesses = worker.harnesses.length > 0 ? worker.harnesses.join(', ') : 'none';
    // The exec interpreter is a fact the model must know before writing a
    // worker_exec script: PowerShell syntax sent to bash fails in confusing ways.
    const exec = worker.harnesses.includes('exec') ? ` (exec: ${worker.exec_shell})` : '';
    lines.push(
      `- ${worker.id} — ${worker.os}, host ${worker.host}, harnesses: ${harnesses}${exec}`,
    );
    const fact = health?.get(worker.id);
    if (!fact) continue;
    // `ok` is the quiet default: printing it (with an ever-moving last-seen)
    // would change the system prompt every turn for no decision.
    if (fact.status !== 'ok') {
      const seen =
        fact.lastSeenAt === null
          ? 'never seen'
          : `last seen ${ageBucket(Math.max(0, now - fact.lastSeenAt))}`;
      lines.push(`  health: ${fact.status} (${seen})`);
    }
    if (fact.lastFailure && now - fact.lastFailure.at < 24 * 3_600_000) {
      const reason = fact.lastFailure.reason ? ` — ${fact.lastFailure.reason}` : '';
      lines.push(
        `  last failure: ${fact.lastFailure.harness} · ${fact.lastFailure.status} · ${ageBucket(
          Math.max(0, now - fact.lastFailure.at),
        )}${reason}`,
      );
    }
  }
  if (lines.length === 2) return undefined;

  lines.push(
    '',
    '- Use `worker_run` for harness tasks.',
    '- Use `worker_health` before dispatching when a worker’s health above is not `ok` (or is absent), or when the last failure is recent: a stale token or an unreachable host is cheaper to find out this way than with a failed job.',
    '- After an authentication failure on a harness, do not retry the same harness on that worker: switch harness once, or report that the worker needs a login.',
    '- Do NOT ssh to a worker from `shell` — that bypasses audit, budget and `/bot kill`, and the private key must not be used directly.',
    // Sizing rules, from a real dispatch: one prompt asking for a thirteen-step
    // PATH + registry + npm + plugin sweep ran 714s and was cancelled, while the
    // same harness answered three narrow prompts in 29s, 78s and 127s.
    '- One job, one thing: keep a dispatch to what a harness finishes in about two minutes. A sweep that would take ten steps is several jobs, not one bigger prompt.',
    '- Do not pass `timeout_ms` — the bot policy already sets the wall-clock ceiling, and a shorter one you pick yourself kills the job mid-run.',
    '- Do not pass `wait`: a dispatch returns a job id immediately.',
    // Replaces "poll worker_status" advice that cost 60 rounds in one turn: the
    // plane now wakes this conversation with the result (§16.3), so a poll loop is
    // both unnecessary and the fastest way to exhaust the tool budget.
    '- The job reports back: when it finishes, this conversation is woken with its status and output tail, and your reply goes to the user. End the turn after dispatching; do not poll `worker_status` in a loop.',
    '- Poll only when you actually need to act mid-run: one `worker_status` to see whether it is alive (`output:` / `silence:` say so), and `worker_cancel` when it truly is stuck rather than silent.',
    '- Report the job’s real `status` and exit code. A job that ended `timeout` or `cancelled` did not fail at its instruction — say what it reached, then continue it with `session_ref` or split it, never as “the tool is broken”.',
    // Both sentences come from one 15-minute turn: a codex run with an expired
    // token wrote nothing for 7 minutes and was then cancelled, and the retry went
    // to the same harness because nothing in the result said "credentials".
    '- A job whose log says `no output in …ms` never started: the harness is stuck (login prompt, expired credentials, waiting on stdin). Do not re-dispatch to that harness on that worker — pick another one, or say the worker needs a login.',
    '- A job whose log says `cannot authenticate` has a broken credential for that harness. Retrying it, or re-running the same prompt with the same harness, wastes the whole budget: switch harness once, and if that fails too, report the credential problem instead of retrying again.',
  );
  return lines.join('\n');
}

/**
 * Fold the worker registry and the job ledger into the facts the capability
 * block prints.
 *
 * Read per turn from the services (not from config): `workers.status` is the
 * health probe's verdict and `worker_jobs` is where a failure's actual reason
 * lives. Missing services or rows degrade to `unknown` - an experimental layer
 * must not fail a turn because a table has not been written yet.
 */
function workerHealthSnapshot(
  bots: AppServices['bots'] | undefined,
  workerIds: readonly string[],
  logger?: Logger,
): WorkerHealthSnapshot | undefined {
  const workers = bots?.workerRepository;
  const jobs = bots?.workerJobRepository;
  if (!workers || !jobs) return undefined;
  try {
    const snapshot = new Map<string, WorkerHealthFact>();
    for (const id of workerIds) {
      const row = workers.findById(id);
      const failure = jobs.latestFailure(id);
      const fact: WorkerHealthFact = {
        status: row?.status ?? 'unknown',
        lastSeenAt: row?.last_seen_at ?? null,
      };
      if (failure) {
        fact.lastFailure = {
          harness: failure.harness,
          status: failure.status,
          at: failure.ended_at ?? failure.started_at,
          reason: failureReason(failure.output_tail, failure.output_head),
        };
      }
      snapshot.set(id, fact);
    }
    return snapshot;
  } catch (err) {
    // Health is advisory: a broken read must not fail the turn (the same rule
    // `resolveBot` follows for the router).
    logger?.warn({ err }, '[agent-factory] worker health snapshot failed - prompt stays static');
    return undefined;
  }
}

/**
 * Sort tools by name in codepoint order.
 *
 * The declaration order is part of the head bytes (cache-head.ts), so the
 * same tool set must always serialize identically across restarts and MCP
 * reconnects. Deliberately NOT `localeCompare`: locale-dependent collation
 * varies by machine/ICU build and would drift the head between processes.
 * Equal names keep their relative order (stable sort) — duplicates are a
 * pre-existing defect this must not silently reorder into something else.
 */
function sortToolsByName(tools: readonly unknown[]): unknown[] {
  return [...tools].sort((a, b) => {
    const an = fieldText(a, 'name');
    const bn = fieldText(b, 'name');
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
}

function mergeProviderKeys(
  apiKeys: Record<string, string>,
  baseUrls: Record<string, string>,
  config: AppConfig,
): void {
  // providerKeys (lowest priority, per-provider defaults)
  for (const [name, pk] of Object.entries(config.providerKeys ?? {})) {
    if (pk.apiKey) apiKeys[name] = pk.apiKey;
    if (pk.baseUrl) baseUrls[name] = pk.baseUrl;
  }
  // customProviders (medium priority)
  for (const cp of config.customProviders ?? []) {
    apiKeys[cp.provider] = cp.apiKey;
    baseUrls[cp.provider] = cp.baseUrl;
  }
  // piAi (highest priority for the primary provider)
  if (config.piAi.apiKey) apiKeys[config.piAi.provider] = config.piAi.apiKey;
  if (config.piAi.baseUrl) baseUrls[config.piAi.provider] = config.piAi.baseUrl;
}

/**
 * Resolve the API key for a provider, mirroring the agent loop's priority:
 * customProviders → provider_keys → piAi.apiKey (primary provider only).
 * Shared by agent-factory's getApiKey and auxiliary LLM callers (harness
 * optimizer, session titles) so every outbound call uses the same key source.
 */
export function resolveProviderApiKey(config: AppConfig, provider: string): string | undefined {
  // 1. Custom providers (explicit per-provider key)
  const cp = config.customProviders?.find((p) => p.provider === provider);
  if (cp?.apiKey) return cp.apiKey;
  // 2. Built-in provider keys (from config.yaml provider_keys)
  const pk = config.providerKeys?.[provider];
  if (pk?.apiKey) return pk.apiKey;
  // 3. Primary model's provider (piAi.apiKey from config.yaml provider.api_key)
  if (provider === config.piAi.provider && config.piAi.apiKey) return config.piAi.apiKey;
  return undefined;
}

function buildSummaryLLMConfig(config: AppConfig): SummaryLLMConfig {
  const apiKeys: Record<string, string> = {};
  const baseUrls: Record<string, string> = {};

  mergeProviderKeys(apiKeys, baseUrls, config);
  // Use memory_aux_models → primary model → fallback_models chain
  const memAux = config.memoryAuxModels;
  const mainModel = `${config.piAi.provider}/${config.piAi.model}`;
  return {
    modelRef: memAux?.primary || mainModel,
    fallbackRefs: [
      ...(memAux?.fallback_models ?? []),
      ...(memAux?.primary ? [] : config.fallbackModels),
    ],
    apiKeys,
    baseUrls,
    outputLanguage: config.memory.outputLanguage,
  };
}

function textBlockChars(blocks: Array<{ type?: string; text?: string }>): number {
  return blocks.reduce(
    (sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0),
    0,
  );
}

function resolveResponseLanguage(config: AppConfig): string {
  const outputLang = config.memory?.outputLanguage;
  if (outputLang && outputLang !== 'Auto') {
    return outputLang; // Already a full language name, e.g. "Simplified Chinese"
  }
  // Fall back from uiLanguage locale code
  const uiLang = config.uiLanguage ?? 'zh-CN';
  return uiLang.startsWith('zh') ? 'Simplified Chinese' : 'English';
}

function shouldKeepFullToolResultInContext(toolName: string): boolean {
  return ['web_search', 'web-search', 'web_fetch'].includes(toolName);
}

/** Build a compact one-line "label: first sentence" snippet for the tools catalog layer. */
function toolOneLineSnippet(tool: { name?: string; label?: string; description?: string }): string {
  const label =
    typeof tool.label === 'string' && tool.label.length > 0 ? tool.label : (tool.name ?? '');
  const desc = typeof tool.description === 'string' ? tool.description : '';
  const firstLine = desc.split('\n')[0] ?? '';
  const firstSentence = firstLine.split(/(?<=[.!?。！？])\s/)[0]?.trim() ?? '';
  const body = firstSentence || firstLine.trim().slice(0, 60) || '';
  return `${label}: ${body}`.slice(0, 120);
}

/** Options for creating an Agent instance. */
export interface AgentCreateOptions {
  message?: string;
  agentId?: string;
  systemPrompt?: string;
  model?: any;
  /** Per-turn thinking/reasoning level override (WebUI chat input's reasoning
   *  selector). Valid values: off|minimal|low|medium|high|xhigh|max. Wins over
   *  the per-model config and the global defaultReasoningLevel. */
  reasoningLevel?: string;
  /** Concrete thinking level the previous turn ran with. The `auto` policy
   *  keeps it when the new message carries no signal for a different level. */
  previousThinkingLevel?: string;
  tools?: any[];
  /** Extra tools to append to the agent's tool list (used by channels for send_media). */
  extraTools?: any[];
  sessionId?: string;
  chatId?: string;
  /** WebUI project id — enables project-scope memory writes via memory-store. */
  projectId?: string;
  messageId?: string;
  /** Operator identity of the current message sender (e.g. Feishu open_id).
   *  Threaded into approval request records as the requester so approval
   *  callbacks can verify the clicker is the requester. */
  senderId?: string;
  historyMessages?: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string }>;
    timestamp: number;
  }>;
  turnContext?: AgentTurnContext;
  channel?: string;
  computerUseAllowed?: boolean;
  toolsProfileOverride?: ToolProfileId;
  policyScope?: AgentPolicyScope;
  policyAgentId?: string;
  /** Non-Feishu channel approval message sender. */
  channelApprovalSender?: BeforeToolCallDeps['channelApprovalSender'];
  /** Channel-specific Computer Use screenshot sender. */
  computerUseImageSender?: (image: { data: string; mimeType: string }) => Promise<string>;
  /** v5: Spawn as child agent with optimized prompt */
  isChildAgent?: boolean;
  /** v5: Task description for child agent */
  childTaskDescription?: string;
  /** Maximum retry attempts for transient provider/transport errors (0 disables). */
  maxRetries?: number;
  /** Cold-recovery seed (review 2026-12-07 #P4): the stored compression summary
   *  a rebuilt session resumes from. Passed through to the transform so it is
   *  stored under the transform's own scope key — agent-service cannot compute
   *  that key (it does not know the runtimeAgentId the factory resolves). */
  compressionSummarySeed?: string;
}

interface ResolvedSkillScope {
  scope: 'global' | 'skill';
  scopeKey: string;
}

/** Minimal Feishu client interface for sending approval cards and media. */
export interface FeishuApprovalClient {
  sendApprovalCard(chatId: string, card: Record<string, unknown>): Promise<string>;
  recallMessage?(messageId: string): Promise<void>;
  uploadImage?(
    image: Buffer | string,
    imageType?: 'message' | 'avatar',
  ): Promise<{ imageKey: string }>;
  uploadFile?(
    file: Buffer | string,
    fileName: string,
    fileType: string,
    duration?: number,
  ): Promise<{ fileKey: string }>;
  sendMessage?(params: {
    receive_id: string;
    receive_id_type: string;
    msg_type: string;
    content: string;
    uuid?: string;
  }): Promise<any>;
  updateMessage?(messageId: string, msgType: string, card: Record<string, unknown>): Promise<void>;
}

export interface AgentTurnContext {
  chatId?: string;
  messageId?: string;
  /** Operator identity of the current message sender (e.g. Feishu open_id). */
  senderId?: string;
  replyDispatcher?: ReplyDispatcher;
  /** Factory to create a fresh channel-specific dispatcher (used by followUp). */
  replyDispatcherFactory?: () => ReplyDispatcher;
  /** Message with $skill-id stripped (set by skill fast path). Falls back to original input. */
  effectiveMessage?: string;
  /** Skill name activated for this turn (set when a skill matches via trigger or explicit command). */
  activatedSkillName?: string;
  /** Skill id (manifest id) activated for this turn — the stable identifier
   *  used for metrics and harness failure context. */
  activatedSkillId?: string;
  /** True while the current turn's user message arrived over the voice channel.
   *  Read lazily by the transform so the reply-style trailing block follows the
   *  turn boundary without rebuilding the system-prompt head. */
  voiceMode?: boolean;
  /**
   * Epoch ms at which the current turn began, stamped by AgentService at the
   * top of every turn (execute and the followUp idle-card path).
   *
   * It is the turn's own lower bound for "past" content: anything created at
   * or after this instant is *this* turn, not history. The transform's providers
   * are built once per runtime and read this lazily at call time, so a value set
   * mid-life is seen by the next retrieval — a snapshot captured at agent
   * construction would stay frozen at the first turn's value forever.
   */
  turnStartedAt?: number;
  // ── Jev judgment kernel turn-start overrides ──
  /** Judged skills.disclosure allow-set: surviving candidate manifest ids.
   *  Applied by activateSkill only when present (active+judged). */
  judgedSkillIds?: string[];
  /**
   * Judged tool.preselect shortlist for THIS turn's message (BM25 rank order,
   * already narrowed by the judge). Set by AgentService at turn start — the
   * tool assembly path is synchronous, so the judge call has to be awaited
   * there. Only names present in the assembled deferred catalog are hinted.
   */
  preselectedToolNames?: string[];
}

/** Options for the approval integration. */
export interface AgentFactoryOptions {
  approvalGate?: ApprovalGate;
  feishuClient?: FeishuApprovalClient;
  approvalTimeoutMs?: number;
  approvalTimeoutAction?: 'deny' | 'allow';
  shellEnabled?: boolean;
  approvalRequestRepo?: ApprovalRequestRepository;
  /** Cold-session resume source: the latest compression summary per session.
   *  Absent (tests, child agents) means summaries stay in memory only. */
  contextSummaryRepository?: SessionContextSummaryRepository;
  /** Channel-agnostic approval UI port (Feishu impl injected at bootstrap). */
  approvalPort?: ApprovalUiPort;
  cronServiceFactory?: () => any;
  policyCenter?: PolicyCenter;
  orchestratorFactory?: () => Orchestrator | undefined;
  getServices?: () => AppServices | undefined;
  onApprovalAutoReject?: (
    requestId: string,
    reason: 'timeout' | 'stale_after_restart' | 'expired_before_recovery' | 'steered',
  ) => void;
  onApprovalAutoApprove?: (requestId: string) => void;
  /** Called when a human approves a file-access approval; wired by the
   *  composer to grantFileServeAccess so the approved path becomes servable
   *  by the WebUI for the allowlist TTL (report #6b option B). */
  onFileServeApproved?: (info: { path: string; requestId: string }) => void;
  logger?: Logger;
  promptManager?: PromptManager;
  userQuestionStore?: import('./user-question-store.js').UserQuestionStore;
}

/** Factory that produces configured Agent instances. */
export interface AgentFactory {
  create(options?: AgentCreateOptions): Agent;
  updateConfig(config: AppConfig): void;
  resolveApproval(requestId: string, decision: ApprovalDecisionType): boolean;
  rejectPendingApprovals(sessionKey: string, reason?: 'stopped_by_user' | 'steered'): number;
  /** Resolve the first pending approval for a session. Returns false if none pending. */
  resolveFirstPendingApproval(sessionKey: string, decision: ApprovalDecisionType): boolean;
  /** Resolve all pending approvals for a session. Returns count. */
  resolveAllPendingApprovals(sessionKey: string, decision: ApprovalDecisionType): number;
  /** Resolve a pending user question. Returns false if not found. */
  resolveUserQuestion(requestId: string, answer: string): boolean;
  /** Resolve the first pending user question for a session. Returns false if none. */
  resolveFirstPendingQuestion(sessionKey: string, answer: string): boolean;
  /** Reject all pending user questions for a session. Returns count. */
  rejectPendingQuestions(sessionKey: string): number;
  /** v9: Get compression model config for overflow recovery. */
  getAutoCompressConfig():
    | {
        contextWindow: number;
        mainModelRef: string;
        globalFallbackRefs: string[];
        compressModelRef?: string;
        compressFallbackRefs?: string[];
        apiKeys: Record<string, string>;
        baseUrls: Record<string, string>;
        baseUrl?: string;
      }
    | undefined;
}

/** Dependencies required by the factory. */
export interface AgentFactoryServices {
  config: AppConfig;
  toolRegistry: ToolRegistry;
  skillRegistry?: SkillRegistry;
  defaultModel?: any;
  memoryRetriever?: any;
  personaStore?: PersonaStore;
  agentManager?: AgentManager;
  computerUseHost?: ComputerUseHost;
}

// ─── System Prompt ───

function buildDefaultSystemPrompt(_lang?: string): string {
  return [
    'You are OhMyAgent, a helpful AI assistant.',
    '',
    '## Memory',
    `You have long-term memory capabilities. Use the memory tools to manage information:
- **memory-store**: Save durable user attributes — how to address the user, their identity, long-term preferences, decisions.
- **memory-recall**: Search your memory when you need context about the user or past conversations.
- **summarize-session**: When a discussion topic or task has reached a natural conclusion, call this to summarize the conversation into long-term memory.

**CRITICAL RULES — MUST FOLLOW:**
1. When the user shares the following, **immediately call memory-store** (do NOT just verbally acknowledge):
   - Their name or how they want to be addressed (e.g., "call me XX")
   - Your name or identity (e.g., "your name is XX")
   - Personal preferences, habits, devices, skills, etc.
2. Do NOT store volatile state: directory/file listings and counts, the current time or environment snapshot, this task's output format requirements, or a narration of what already happened. These live in the session transcript — use session_search when you need them.
3. Use memory-recall to search memory when you need context about the user or past discussions.
4. After completing complex tasks or multi-turn discussions, call summarize-session.

Example: User says "My name is Bob, call me Boss. Your name is Helper." → Immediately call memory-store twice: once for the user's name/preference, once for your name. Do not just reply "OK" without calling the tools.`,
    '',
    '## Scheduled Tasks (cronjob)',
    `You can create scheduled/reminder tasks using the **cronjob** tool. Use it when the user:
- Asks for a reminder (e.g., "remind me to check logs in 30 minutes")
- Requests periodic reports or messages (e.g., "send me a summary every morning at 9am")
- Wants delayed execution (e.g., "run this task in 5 minutes")

**CRITICAL: Create the cron job immediately, without asking clarifying questions.**

**The prompt parameter is key — it determines what the user ultimately sees.**
- prompt must be the final message the user will receive, written in natural language, e.g. "Time to read the news! Check out today's top stories"
- prompt is NOT an instruction for another agent — it IS the final message itself
- For pure reminders: write the reminder content directly, not in instruction format like "remind user to XXX"
- For information-gathering: write what to fetch, e.g. "Search for today's top AI news and summarize"

When the user says something like "remind me in X minutes about YYY":
  1. Call cronjob with action=create, name="Remind YYY", schedule="Xm", prompt="YYY"
  2. Then reply: "Reminder set for YYY in X minutes"
Do NOT ask how/when/frequency.

Schedule format examples:
- "5m" or "30m" = once after a delay (minutes/hours/days)
- "every 2h" or "every 1d" = repeat at fixed intervals
- "0 9 * * *" = cron expression (daily at 9:00)

Results are automatically delivered to this chat — you do NOT need to provide a chat_id.`,
  ].join('\n');
}

// ─── Tool Search helper (resolveModelContextLength moved to model-resolver.ts) ───

// ─── Episodic injection retrieval ───

export interface EpisodicSearchParams {
  db: Database.Database;
  /** The turn's user text — the same query the tool would get. */
  query: string;
  /** TOTAL entries to return, neighbourhood expansion included. */
  limit: number;
  /** Only an explicitly selected project narrows the search. */
  projectId?: string;
  /**
   * Epoch ms at which the current turn began. Everything created at or after it
   * is this turn's own writing, so the search stops one millisecond before it.
   *
   * Why this has to be a bound and not a relevance question: on the WebUI path
   * the user message is persisted at turn start, *before* the transform runs, so
   * an unbounded search matches the query against itself — the turn's own
   * sentence comes back as the top "recent conversation" excerpt and takes one
   * of the two injection slots. Undefined means "no turn context" (a child agent
   * built outside AgentService): fall back to "everything up to now", which is
   * the pre-guard behaviour.
   */
  turnStart?: number;
}

/**
 * The episodic provider's retrieval: raw conversation excerpts for the
 * `<recent_conversation>` block, best first.
 *
 * Exported because the self-echo guard above is a property of this function,
 * not of the wiring: a test that drives the transform with a stub provider
 * cannot see whether the real one excludes the current turn.
 */
export function searchEpisodicContext(params: EpisodicSearchParams): EpisodicContextItem[] {
  const { db, query, limit, projectId, turnStart } = params;
  // `until` is inclusive, so the last instant that may be injected is one
  // millisecond before the turn began.
  const lastPastInstant =
    typeof turnStart === 'number' && turnStart > 0 ? turnStart - 1 : undefined;
  const hits = searchMessages({
    db,
    query,
    limit,
    until: lastPastInstant ?? Date.now(),
    // Same derivation as the tool: only an explicitly selected project narrows
    // the search; an IM turn keeps every session visible.
    policy: projectId ? { projectId } : {},
  });
  const items = hits.map((hit) => ({
    createdAt: hit.created_at,
    channel: hit.channel,
    sessionTitle: hit.session_title,
    role: hit.role,
    excerpt: hit.snippet,
    // Relevance, for the cross-block budget: the transform ranks this lane's
    // items against each other and needs the number the search already computed
    // rather than only the order. `conversation-search` normalises BM25 into
    // (0,1) and gives a ±1 neighbour 0 — a neighbour is context, not a hit, and
    // it loses the budget first.
    score: hit.score,
    // Carried for the per-turn injection event (plan §6 K0 item 3): the block
    // renders only text, but the row that records the injection names the
    // messages, so a later `session_search` hit can be traced back to it.
    messageId: hit.message_id,
  }));
  // `until` bounds FTS hits only. The ±1 neighbourhood expansion that turns a hit
  // into the exchange around it is rebuilt from the session timeline and ignores
  // the window, so this turn's own user message still arrives as the neighbour of
  // the last pre-turn message. Drop anything at or after the turn start here —
  // and anything whose timestamp cannot be proven older, which is the same
  // mistake wearing a different hat.
  if (lastPastInstant === undefined) return items;
  return items.filter((item) => item.createdAt > 0 && item.createdAt <= lastPastInstant);
}

// ─── Notes injection retrieval (§4 U1) ───

/**
 * Notes per injection. The transform re-caps at its own default, so asking for
 * more here would only cost a wider query.
 */
const NOTES_CONTEXT_ITEMS = 2;

export interface NotesSearchContextParams {
  notes: NotesService;
  /** The turn's user text, already gated on being a back-reference by the transform. */
  query: string;
  /** The turn's read rule: project / chat / session, the same shape `notes_search` uses. */
  context: NoteScopeContext;
}

/**
 * The notes lane's retrieval: approved notes for a back-reference, best first.
 *
 * Two things separate this from `list({ q })`:
 *
 * - **The back-reference words are not search terms.** 「上次那个命令」 has no
 *   subject: 上次 and 那个 are conversational deixis, and a BM25 query built from
 *   them matches whatever else happens to share those words. They are stripped
 *   first (by the same module that decides the block's trigger, so the two can
 *   never disagree) and only the remainder is searched.
 * - **Nothing left is an answer, not a failure.** 「还记得吗」 strips to nothing;
 *   searching it would return an empty list, when what the turn actually asks is
 *   "what have I written down at all". That case falls back to the newest
 *   approved notes and reports `mode: 'recent'`, so the block can say it is a
 *   shelf rather than a match — a model handed the same list under a "relevant
 *   notes" header will answer last week's question with this week's note.
 *
 * Exported because the fallback is a property of this function rather than of the
 * wiring: a test with a stub provider cannot see which of the two modes a real
 * query takes.
 */
export function searchNotesContext(
  params: NotesSearchContextParams,
): NotesContextOffer | undefined {
  const remainder = stripBackReferencePhrases(params.query);
  // The same predicate the repository uses to decide "a search that matches
  // nothing" (`noteSearchClause`): a remainder with no indexable term is not a
  // query, so passing it would turn the fallback into an empty result.
  const matched = buildFtsQuery(remainder) !== null;
  const listed = params.notes.list({
    status: 'active',
    ...(matched ? { q: remainder } : {}),
    limit: NOTES_CONTEXT_ITEMS,
    context: params.context,
  });
  const items = listed.notes.map((note) => ({
    id: note.id,
    title: note.title,
    summary: note.summary,
  }));
  if (items.length === 0) return undefined;
  return { mode: matched ? 'matched' : 'recent', items };
}

// ─── Factory ───

/** Fail fast: an approval hook with no PolicyCenter would gate nothing. */
function missingPolicyCenter(): never {
  throw new Error(
    'AgentFactory: approvalGate was provided without a policyCenter — every tool would be ungated',
  );
}

export function createAgentFactory(
  services: AgentFactoryServices,
  factoryOptions: AgentFactoryOptions = {},
): AgentFactory {
  const {
    toolRegistry,
    skillRegistry,
    defaultModel,
    memoryRetriever,
    personaStore,
    agentManager,
    computerUseHost,
  } = services;
  const configRef = { current: services.config };
  const {
    approvalGate,
    feishuClient,
    approvalTimeoutMs = 600_000,
    approvalTimeoutAction = 'deny',
    shellEnabled = true,
    approvalRequestRepo,
    contextSummaryRepository,
    approvalPort,
    policyCenter,
    orchestratorFactory,
    getServices,
    logger,
    promptManager,
  } = factoryOptions;

  const pendingApprovals = new PendingApprovalStore({
    onAutoReject: factoryOptions.onApprovalAutoReject,
    onAutoApprove: factoryOptions.onApprovalAutoApprove,
    onFileServeApproved: factoryOptions.onFileServeApproved,
    timeoutAction: approvalTimeoutAction,
  });

  if (approvalRequestRepo) {
    pendingApprovals.recoverFromDB(approvalRequestRepo);
  }

  // Mutable refs updated on hot reload
  let _approvalTimeoutMs = approvalTimeoutMs;
  let _shellEnabled = shellEnabled;

  /**
   * The bot that owns this chat, or `undefined` for the single-agent path
   * (MyDocs/BOT_FEATURE_PLAN.md §4, §17.2).
   *
   * `getServices()?.bots` exists only while `bots.enabled`, and the router
   * reports its own failures as a miss — this guard is the second half of that
   * promise, because an experimental layer must not be able to fail a turn.
   */
  const resolveBot = (channel?: string, chatId?: string): ResolvedBot | undefined => {
    const router: BotResolver | undefined = getServices?.()?.bots?.router;
    if (!router) return undefined;
    try {
      // Pass the raw channel key: the router tries an account-scoped binding
      // (`feishu:<id>`) first and falls back to the base channel type.
      return router.resolve(channel, chatId);
    } catch (err) {
      logger?.warn({ err, channel, chatId }, '[agent-factory] bot lookup failed — default path');
      return undefined;
    }
  };

  const factory: AgentFactory = {
    updateConfig(cfg: AppConfig): void {
      configRef.current = cfg;
      _approvalTimeoutMs = cfg.tools.shellApprovalTimeoutSec * 1000;
      _shellEnabled = cfg.tools.shellEnabled;
      pendingApprovals.setTimeoutAction(cfg.tools.shellApprovalTimeoutAction);
    },

    create(options?: AgentCreateOptions): Agent {
      // ── Bot layer (§4) ──
      // A chat bound to a bot answers *as that bot*: §5.1 makes its `agent:`
      // entry the persona/model/tool-profile source (the bot is the identity
      // this chat was bound to, so it wins over the channel's default agent),
      // and `persona_append` is the only sentence this layer adds — appended to
      // the prompt tail below, never substituted for the agent's own prompt.
      // Unknown agent ids fail at boot (bots init), so a resolved bot normally
      // has one; the fallback chain below keeps a bot whose `agents:` entry was
      // deleted from breaking the chat.
      const bot = resolveBot(options?.channel, options?.chatId);
      const botAgent = bot && agentManager ? agentManager.get(bot.agentId) : undefined;
      // §15.4 per-chat deny list. Read from the row the config sync wrote, not
      // from `config.yaml`: a hot turn must not re-parse the file, and the
      // repository copy is what the runtime already trusts for the bot's
      // identity. Empty on every non-bot turn. Used twice below: the policy
      // scope (enforcement) and the assembled tool list / catalog (so the
      // prompt never advertises a name that can only be rejected).
      const botDeniedTools = bot ? parseDeniedTools(bot.policyJson) : [];

      let agentConfig: ResolvedAgentConfig | undefined;
      if (agentManager) {
        const baseChannelType = baseChannel(options?.channel) || undefined;
        agentConfig =
          botAgent ??
          (options?.agentId
            ? (agentManager.get(options.agentId) ?? agentManager.getDefault(baseChannelType))
            : agentManager.getDefault(baseChannelType));
      }

      // ── Model resolution (extracted to model-resolver.ts) ──
      const resolvedModel = resolveModel({
        explicitModel: options?.model,
        agentConfig,
        servicesDefaultModel: defaultModel,
        config: configRef.current,
        reasoningLevelOverride: options?.reasoningLevel,
        userText: options?.message,
        previousLevel: options?.previousThinkingLevel,
      });
      const {
        model,
        modelProvider,
        modelId,
        cacheProfile,
        thinkingLevel,
        reasoningPolicy,
        fallbackModels,
        contextWindow,
      } = resolvedModel;

      // ── Base tools (will be piped through assembleAgentTools below) ──
      // MCP visibility is resolved once per Agent creation and shared by the
      // profile filter, the catalog mirror and the runtime policy scope, so all
      // three layers reach the same verdict for `mcp__*` names. `undefined`
      // (no `mcp:` section, or MCP switched off) keeps every pre-MCP path.
      const mcpSection = configRef.current.mcp;
      const mcpVisibility: McpVisibilityConfig | undefined =
        mcpSection && mcpSection.enabled !== false ? mcpSection : undefined;
      // `exposure: 'direct'` MCP tools must be declared up front (§7); the MCP
      // manager owns which registered names those are. No manager (MCP off)
      // leaves tool_search's `forceVisible` semantics untouched. Resolved once
      // here because BOTH the catalog mirror (deferral annotation) and Stage 8
      // of the tool pipeline need the same list.
      const mcpAlwaysVisibleTools = getServices?.()?.mcpManager?.alwaysVisibleTools();
      let tools = options?.tools ?? toolRegistry.listAsAgentTools();

      if (agentConfig && !options?.tools) {
        tools = agentManager!.resolveTools(agentConfig, undefined, mcpVisibility);
      }

      // Review 2026-12-07 #P5-3: sort the BASE tools before anything derives
      // from them. The one-line prompt catalog (availableTools) is built from
      // this array below, and the pipeline preserves relative order except
      // for appends — sorting here makes the catalog's byte layout stable
      // too. The final array is sorted again after the pipeline (below),
      // because stages 5–8 append wrapped/deferred tools.
      tools = sortToolsByName(tools);

      let systemPrompt =
        options?.systemPrompt ?? buildDefaultSystemPrompt(configRef.current.uiLanguage);

      if (agentConfig && !options?.systemPrompt) {
        // Empty agent prompt → no override layer. The PromptManager base
        // layer (Task Execution, Memory, cronjob, ...) is the system default;
        // falling back to the legacy built-in prompt here would duplicate it.
        systemPrompt = agentConfig.system_prompt?.trim() ? agentConfig.system_prompt : '';
      }

      // Render template variables in agent system_prompt
      if (promptManager && agentConfig && !options?.systemPrompt) {
        const renderedAgent = promptManager.renderTemplate(systemPrompt, {
          agent_name: agentConfig.name ?? '',
          agent_id: agentConfig.id ?? '',
          // NOTE: no `current_time` here — dynamic dates are injected per-turn
          // into the LAST user message by context-transform.ts instead. Keeping
          // the system prompt byte-stable preserves provider prefix caching and
          // avoids UTC-vs-local timezone mismatches (toISOString is UTC).
          channel: baseChannel(options?.channel) || 'unknown',
          ui_language: configRef.current.uiLanguage ?? 'zh-CN',
        });
        // Empty content → PromptManager.buildAgentLayer skips it (falsy check),
        // so no override layer is registered for blank prompts.
        promptManager.registerAgentOverride(agentConfig.id, renderedAgent);
        systemPrompt = renderedAgent;
      }

      // ── Skill activation (extracted to skill-activator.ts) ──
      const activation = activateSkill(options?.message ?? '', options?.sessionId ?? 'default', {
        skillRegistry,
        approvalGate,
        logger,
        // Jev kernel (phase-1): judged skills.disclosure allow-set — present
        // only in active+judged mode, undefined otherwise (current behavior).
        prejudgedAllowIds: options?.turnContext?.judgedSkillIds,
        getServices: getServices
          ? () =>
              getServices()
                ? { skillMetricsService: getServices()!.skillMetricsService }
                : undefined
          : undefined,
      });
      const { compiled } = activation;
      const resolvedSkillScope: ResolvedSkillScope = activation.scope;
      if (options) options.message = activation.cleanMessage;
      if (compiled) {
        logger?.info(
          {
            skillScope: resolvedSkillScope,
            hasPromptLayers: !!compiled.promptLayers?.length,
            allowedTools: compiled.allowedTools,
          },
          '[agent-factory] skill context applied to agent',
        );
      }

      // Assemble final system prompt via PromptManager (v5)
      // Skip when caller provided an explicit systemPrompt override (e.g. cron delivery)
      // Effective tools profile for this turn (skill override > explicit > global).
      // Computed before prompt assembly — used by the catalog filter inside the
      // assembly block AND by the runtime policy scope / tool pipeline below.
      const skillProfile = compiled?.toolsProfile;
      const effectiveProfile: ToolProfileId =
        options?.toolsProfileOverride ?? skillProfile ?? 'standard';
      // P1: skill strict tool surface — replaces the profile baseline in the
      // pipeline filter and the runtime one-line catalog.
      const skillToolsStrict = compiled?.toolsSurfaceStrict === true;
      const skillAllowedTools = compiled?.allowedTools;
      const skillDeniedTools = compiled?.deniedTools;
      // P4: per-turn intent narrowing — only when NO skill owns the turn
      // (strict mode replaces it entirely; skill-activated turns are already
      // domain-scoped by the skill itself).
      const intentNarrowingEnabled = (configRef.current.tools.intentNarrowing ?? 'auto') !== 'off';
      // P4: regex floor only — the narrowing domain comes from the
      // deterministic rule scan (no judge is consulted on this path).
      //
      // LIFECYCLE DECISION (review 2026-12-07 #P5-4): intent narrowing is
      // resolved at Agent creation and lives with the runtime. Re-narrowing
      // per turn would change the tool-declaration block (a head byte change)
      // every time the domain flips, re-billing the whole cache anchor per
      // flip — the review's red line forbids exactly that. Accepted
      // consequence: narrowing only shapes the tool surface of the turn that
      // CREATES the runtime; later turns keep that same surface, and the next
      // cold rebuild (restart, eviction, MCP invalidation) re-narrows against
      // that turn's message. Runtime enforcement is not weakened: the
      // execution-time policy (tool-pipeline / before-tool-call) still rejects
      // calls outside the surface the runtime was created with.
      const intentDomain: IntentDomain | undefined =
        !compiled && intentNarrowingEnabled
          ? detectIntentDomain(options?.message ?? '')?.domain
          : undefined;

      let promptAssembly: ReturnType<PromptManager['assemble']> | undefined;
      if (promptManager && !options?.systemPrompt) {
        // Gather L1 metadata for skills catalog
        let availableSkills: PromptAssemblyOptions['availableSkills'];
        if (skillRegistry?.isLoaded()) {
          const allSkills = skillRegistry.getSkills();
          if (allSkills.length > 0) {
            availableSkills = allSkills.map((s) => ({
              id: s.manifest.id,
              name: s.manifest.name,
              description: s.manifest.description,
              path: `skills/${s.manifest.id}/SKILL.md`,
            }));
          }
        }

        // v7: Agent Team mode — inject orchestrator role layer for primary agent
        const sessionId = options?.sessionId ?? 'default';
        const teamState = teamModeStore.get(sessionId);
        const isTeamMode =
          (teamState?.enabled ?? configRef.current.smart_agent_team.enabled) &&
          !options?.isChildAgent;
        const teamModeMaxChildren =
          teamState?.config.max_children ?? configRef.current.smart_agent_team.max_children ?? 4;

        // Config switch: providers without prompt caching can disable the
        // skills/tools catalog layers to save per-turn tokens (T2).
        const catalogsEnabled = configRef.current.tools.systemPromptCatalogs !== false;

        // One-line tool index for the system prompt (pi-style). Uses the
        // pre-pipeline tool set — names are stable across the pipeline, so
        // the snippets remain accurate for index purposes only.
        // The catalog is filtered by the EFFECTIVE tools profile so it lists
        // only tools this turn can actually execute — otherwise the model may
        // try to call profile-denied tools (wasted cycles) and every request
        // pays catalog tokens for unusable entries.
        let availableTools: Array<{ name: string; snippet: string }> | undefined;
        if (catalogsEnabled) {
          // P1: strict mode narrows the catalog to the skill-allowed surface;
          // otherwise the profile baseline applies.
          let catalogCandidates: any[];
          // A bot's `deny_tools` names tools this chat may not use at all, so
          // listing one would point the model at a guaranteed rejection (and
          // pay catalog tokens for it). Filtered at the source: every branch
          // below narrows the same candidates.
          const catalogSource =
            botDeniedTools.length === 0
              ? tools
              : tools.filter(
                  (t: any) => !matchesAnyToolPattern(botDeniedTools, String(t.name ?? '')),
                );
          const catalogMcpScope = mcpVisibility
            ? toMcpVisibilityScope(effectiveProfile, mcpVisibility)
            : undefined;
          const catalogMcpAllows = (name: string): boolean =>
            catalogMcpScope === undefined || isMcpToolVisible(name, catalogMcpScope) !== false;
          if (skillToolsStrict) {
            // Pattern semantics, mirroring Stage 3 of the tool pipeline —
            // including the MCP deny, which a skill allow-list cannot override.
            const allowedPatterns = skillAllowedTools ?? [];
            const deniedPatterns = skillDeniedTools ?? [];
            catalogCandidates = catalogSource.filter(
              (t: any) =>
                STRICT_FORCED_CORE_TOOLS.has(t.name) ||
                (matchesAnyToolPattern(allowedPatterns, t.name) &&
                  !matchesAnyToolPattern(deniedPatterns, t.name) &&
                  catalogMcpAllows(t.name)),
            );
          } else {
            const allowedCatalogTools = PROFILE_TOOLS[effectiveProfile] || PROFILE_TOOLS.standard;
            if (allowedCatalogTools[0] === '*' || effectiveProfile === 'full') {
              // 'full' is an empty allowlist (= everything visible). But `full`
              // may never re-open a server the operator denied via
              // `mcp.deny_servers`: keep the everything-visible semantics while
              // subtracting MCP denials with the same deny-only predicate every
              // other consumer uses (§12.3).
              catalogCandidates =
                catalogMcpScope === undefined
                  ? catalogSource
                  : catalogSource.filter(
                      (t: any) => isMcpToolVisible(t.name, catalogMcpScope) !== false,
                    );
            } else {
              catalogCandidates = catalogSource.filter(
                (t: any) =>
                  allowedCatalogTools.includes(t.name) ||
                  t.name === 'computer_use' ||
                  (catalogMcpScope !== undefined &&
                    isMcpToolVisible(t.name, catalogMcpScope) === true),
              );
            }
          }

          // Mirror Stage 8's deferral predicate so catalog entries can be
          // annotated with their true callability. Without this the catalog
          // reads "available in this session" for deferred tools too, and the
          // model hallucinates direct calls that fail as unknown tools.
          // `forceVisible` is extraTools UNION the manager's `direct` MCP tools
          // — omitting the latter told the model to search for a tool that was
          // already in its tool array.
          const tsConfig = loadToolSearchConfig(configRef.current);
          const forceVisibleNames = new Set([
            ...(options?.extraTools ?? []).map((t: any) => String(t.name)),
            ...(mcpAlwaysVisibleTools ?? []),
          ]);
          // Stage 3.5 spawn gate: when this agent has spawn disabled, the
          // pipeline removes spawn tools entirely — the catalog must not list
          // them either, or the model searches for tools that cannot exist.
          // `orchestrator.enabled: false` is the global kill switch the pipeline
          // honours too, so it has to close the catalog here as well.
          const spawnGateOpen =
            configRef.current.orchestrator?.enabled !== false &&
            agentConfig?.spawn?.enabled === true;
          const isDeferredHere = (t: any): boolean =>
            tsConfig.enabled !== 'off' &&
            isDeferrable(String(t.name)) &&
            !forceVisibleNames.has(String(t.name));
          const inCatalog = (t: any): boolean =>
            spawnGateOpen || !['spawn_agent', 'plan_and_spawn'].includes(String(t.name));
          // P4 note (review 2026-12-07, option A): intent narrowing
          // (Stage 3.7) reclassifies narrowed-out tools as DEFERRED instead of
          // deleting them — the direct surface narrows, but tool_search still
          // discovers and unlocks them. The catalog therefore keeps listing
          // them (with the deferred annotation), exactly like every other
          // deferred tool: the index and the searchable catalog can never
          // diverge again.
          const deferredCandidates = catalogCandidates.filter((t: any) => inCatalog(t));
          const deferrablePool = deferredCandidates.filter((t: any) => isDeferredHere(t));
          const deferralActive =
            deferrablePool.length > 0 &&
            shouldActivate(tsConfig, estimateTokens(deferrablePool), contextWindow);

          availableTools =
            deferredCandidates.length > 0
              ? deferredCandidates
                  .map((t: any) => ({
                    name: String(t.name ?? ''),
                    snippet:
                      toolOneLineSnippet(t) +
                      (deferralActive && isDeferredHere(t)
                        ? ' [deferred — discover via tool_search, invoke via tool_call]'
                        : ''),
                  }))
                  .filter((t) => t.name.length > 0)
              : undefined;
        }

        // MCP servers come from STATIC config only — this runs before servers
        // connect, so live connection state must not leak into the prompt.
        // `hidden` servers are excluded: their tools are never registered, so
        // advertising them would point the model at tools it cannot call.
        // The shared visibility predicate decides next (§12.3): under a deny
        // (or a non-matching `allow_servers`) every tool of a server is filtered
        // out of the tool array, so listing the server would burn turns on
        // guaranteed failures. The predicate is server-scoped, so probing it
        // with a synthesized name is exact, and the reserved `resources`
        // pseudo-server keeps its `allow_servers` exemption for free.
        const mcpPromptSection = configRef.current.mcp;
        const mcpPromptScope =
          mcpVisibility !== undefined
            ? toMcpVisibilityScope(effectiveProfile, mcpVisibility)
            : undefined;
        const mcpServerVisible = (name: string): boolean =>
          mcpPromptScope === undefined ||
          isMcpToolVisible(`${MCP_TOOL_PREFIX}${name}__probe`, mcpPromptScope) === true;
        const mcpPromptServers =
          mcpPromptSection &&
          mcpPromptSection.enabled !== false &&
          mcpPromptSection.injectSystemPrompt
            ? Object.values(mcpPromptSection.servers ?? {})
                .filter(
                  (s) => s.enabled !== false && s.exposure !== 'hidden' && mcpServerVisible(s.name),
                )
                .map((s) => ({
                  name: s.name,
                  exposure: s.exposure,
                  description: s.description,
                }))
            : undefined;

        promptAssembly = promptManager.assemble({
          agentId: options?.agentId ?? agentConfig?.id,
          availableSkills,
          availableTools: availableTools && availableTools.length > 0 ? availableTools : undefined,
          activeSkillLayers: compiled?.promptLayers,
          isChildAgent: options?.isChildAgent,
          childTaskDescription: options?.childTaskDescription,
          uiLanguage: configRef.current.uiLanguage,
          channel: baseChannel(options?.channel) || undefined,
          isTeamMode,
          teamModeMaxChildren,
          includeCatalogs: catalogsEnabled,
          responseLanguage: resolveResponseLanguage(configRef.current),
          mcpServers:
            mcpPromptServers && mcpPromptServers.length > 0 ? mcpPromptServers : undefined,
        });
        systemPrompt = promptAssembly.systemPrompt;
      } else if (compiled?.promptContent) {
        // Legacy fallback: string concatenation (when PromptManager not available)
        systemPrompt = `${systemPrompt}\n\n${compiled.promptContent}`;
      }

      // §17.2: the worker capability block. A bot chat's model has to know a
      // worker exists and that `shell` + a key is NOT the way to reach it —
      // production showed the model discovering the box with `ssh` from the
      // local shell instead of dispatching through the plane. Placed BEFORE the
      // persona tail so `persona_append` stays the last thing the model reads;
      // absent for a non-bot turn and for a bot that lists no workers.
      if (bot) {
        const botWorkers =
          configRef.current.bots?.items?.find((item) => item.id === bot.id)?.workers ?? [];
        const workerCapabilities = buildWorkerCapabilityBlock(
          configRef.current,
          bot,
          workerHealthSnapshot(getServices?.()?.bots, botWorkers, logger),
        );
        if (workerCapabilities) {
          systemPrompt = systemPrompt
            ? `${systemPrompt}\n\n${workerCapabilities}`
            : workerCapabilities;
        }
      }

      // §5.1: `persona_append` is the tail, so the bot's operating rules are the
      // last thing the model reads while every inherited layer above stays
      // intact. No bot → `systemPrompt` is untouched, byte for byte.
      if (bot?.personaAppend) {
        systemPrompt = systemPrompt ? `${systemPrompt}\n\n${bot.personaAppend}` : bot.personaAppend;
      }

      const sessionId = options?.sessionId;
      const chatId = options?.chatId;
      const messageId = options?.messageId;
      const turnContext = options?.turnContext;
      const runtimeAgentId = options?.policyAgentId ?? agentConfig?.id ?? options?.agentId;

      // §9.4: `worker_jobs.requested_by` names the person, not the session. The
      // platform sender is known here (the channel hands it to the agent service)
      // and nowhere near the tool call, so this is the one hop it takes. Written
      // only for a bot turn: the single-agent path leaves no entry, and its
      // `worker_*` tools never exist in the first place.
      if (bot) {
        getServices?.()?.bots?.requesterIdentity?.remember(sessionId, options?.senderId);
      }

      // Pass skill activation data to agent-service via turnContext.
      // Only set when a skill IS activated — otherwise clear so the next
      // turn falls back to the current input (turnContext is shared across turns).
      if (turnContext) {
        if (compiled) {
          turnContext.effectiveMessage = options?.message;
          turnContext.activatedSkillName =
            activation.activatedSkillNames ?? activation.scope.scopeKey;
          turnContext.activatedSkillId = activation.scope.scopeKey;
          logger?.info(
            { scopeKey: activation.scope.scopeKey, skillNames: turnContext.activatedSkillName },
            '[agent-factory] skill activation names resolved',
          );
        } else {
          turnContext.effectiveMessage = undefined;
          turnContext.activatedSkillName = undefined;
          turnContext.activatedSkillId = undefined;
        }
      }

      // Initialize offloadStore for context offloading (P0)
      const offloadCfg = configRef.current.memory.offloading;
      const offloadBaseDir = resolveOffloadBaseDir(
        offloadCfg?.refDir,
        configRef.current.database.path,
      );
      const offloadStore = offloadCfg?.enabled ? new OffloadStore(offloadBaseDir) : undefined;

      // Initialize Mermaid canvas for task graph tracking (P1)
      const mermaidCanvasCfg = configRef.current.memory.mermaidCanvas;
      const mermaidCanvas = mermaidCanvasCfg?.enabled
        ? offloadStore && sessionId
          ? MermaidCanvas.fromRecords(offloadStore.getSessionRecords(sessionId))
          : new MermaidCanvas()
        : undefined;
      // Lazy phase tagger (initialized fire-and-forget in afterToolCall)
      let phaseTagger: MermaidPhaseTagger | undefined;

      const effectiveShellMode = _shellEnabled
        ? shellModeForProfile(effectiveProfile)
        : ('read-only' as const);
      const basePolicyScope: AgentPolicyScope = options?.policyScope ?? {
        toolsProfile: effectiveProfile,
        readRoots: [],
        writeRoots: [],
        deniedPatterns: [],
        shellExecMode: effectiveShellMode === 'read-only' ? 'safe' : 'balanced',
        sessionApprovals: [],
        appApprovals: [],
        readOnly: effectiveShellMode === 'read-only',
        computerUseEnabled: options?.computerUseAllowed !== false,
        policyMode: configRef.current.policy?.mode ?? 'balanced',
      };
      // The key is only attached when an `mcp:` section exists, so a scope built
      // without MCP config stays shaped exactly as before.
      const mcpScoped: AgentPolicyScope = mcpVisibility
        ? { ...basePolicyScope, mcpVisibility }
        : basePolicyScope;
      // §17.2: the `worker_*` names are exempt from the profile allow-list only
      // inside a bot chat, and this flag is that exemption's key. A bot on a
      // `restricted` agent profile must still be able to dispatch; every other
      // turn — including a `full`-profile one — keeps them invisible.
      //
      // A bot's `deny_tools` rides on the same per-turn scope object, and only
      // when it is non-empty: the key's absence (not an empty array) is what
      // keeps a non-bot turn's scope shaped exactly as before, so one bot's
      // list can neither leak onto the single-agent path nor onto another bot.
      const runtimePolicyScope: AgentPolicyScope = bot
        ? {
            ...mcpScoped,
            botLayer: true,
            ...(botDeniedTools.length > 0 ? { deniedTools: botDeniedTools } : {}),
          }
        : mcpScoped;

      // ── Tool pipeline (extracted to tool-pipeline.ts) ──
      // bridgeRegistry is resolved here because the desktop bridge reminder
      // (in transformContext) also needs it.
      const bridgeRegistry = getServices?.()?.desktopBridgeRegistry;

      // The notes lane's source, and its read rule. Both are resolved once per
      // runtime rather than inside the provider: `notes.enabled` false leaves
      // `notesService` absent, and the honest provider in that case is none at all
      // — not one that runs, asks, and finds nothing (the layer stays off until a
      // restart, exactly like its routes).
      //
      // The scope shape is `notes_search`'s (`notesScopeContext`), built from the
      // same three turn facts: a note that the tool could read must be a note the
      // injection can read, or the block would answer "nothing written down" for a
      // chat whose notes exist.
      const notesService = getServices?.()?.notesService;
      const notesScope: NoteScopeContext = {
        projectId: options?.projectId ?? null,
        channelKey: options?.channel && chatId ? channelScopeKey(options.channel, chatId) : null,
        sessionId: sessionId ?? null,
      };

      // §4: the bot's four dispatch tools. Built per bot id by the bot runtime —
      // the tool registry itself never learns about `src/bots` (§17.2), and a
      // non-bot chat asks for nothing at all. The turn's identity travels with
      // them: `worker_run` writes the chat and the triggering message into the
      // audit row (§8, §9.4), and the scope is the one the pipeline just built —
      // a scope without `botLayer` would have the policy gate deny every call.
      const botWorkerTools = bot
        ? (getServices?.()?.bots?.workerToolsFor(bot.id, {
            sessionId,
            messageId,
            channel: options?.channel,
            chatId,
            agentId: runtimeAgentId,
            policyScope: runtimePolicyScope,
          }) ?? [])
        : [];

      const toolPipelineResult = assembleAgentTools({
        explicitTools: options?.tools,
        toolRegistry,
        agentConfig,
        agentManager,
        config: configRef.current,
        chatId,
        channel: options?.channel,
        sessionId,
        runtimeAgentId,
        projectId: options?.projectId,
        effectiveProfile,
        effectiveShellMode,
        runtimePolicyScope,
        mcpVisibility,
        alwaysVisibleTools: mcpAlwaysVisibleTools,
        skillToolsStrict,
        skillAllowedTools,
        skillDeniedTools,
        intentDomain,
        computerUseAllowed: options?.computerUseAllowed,
        modelProvider,
        modelId,
        modelInput: Array.isArray(model?.input) ? model.input : ['text'],
        contextLength: contextWindow,
        preselectedToolNames: turnContext?.preselectedToolNames,
        // §4: the bot's `worker_*` tools are appended at Stage 5 of the pipeline,
        // i.e. *after* filtering — a bot on a narrow agent profile must still be
        // able to dispatch, or the bot cannot do its only job. No bot → the
        // caller's own extras, unchanged.
        extraTools:
          botWorkerTools.length > 0
            ? [...(options?.extraTools ?? []), ...botWorkerTools]
            : options?.extraTools,
        computerUseHost,
        computerUseImageSender: options?.computerUseImageSender,
        feishuClient: feishuClient,
        policyCenter,
        approvalGate,
        getServices,
        orchestratorFactory,
        createChildAgent: (cfg, task, childOpts) => {
          const childTools = agentManager!
            .resolveTools(cfg, undefined, mcpVisibility)
            .filter((t: any) => t.name !== 'spawn_agent');
          return factory.create({
            agentId: cfg.id,
            systemPrompt: cfg.system_prompt,
            tools: childTools,
            message: task,
            sessionId: childOpts.sessionId,
            toolsProfileOverride: cfg.tools.profile,
            policyScope: childOpts.policyScope,
            policyAgentId: childOpts.agentId,
            computerUseAllowed: childOpts.policyScope?.computerUseEnabled,
            isChildAgent: true,
            childTaskDescription: task,
          });
        },
        cronServiceFactory: factoryOptions.cronServiceFactory,
        agentName: agentConfig?.name,
        agentId: options?.agentId,
        logger,
      });

      // Final guarantee for #P5-3: the pipeline appends (extraTools, cron,
      // deferred flags, spawn wrapping) and rebuilds the array, so sort the
      // result that actually reaches the Agent's declarations. Nothing in the
      // pipeline or the agent loop depends on declaration order (name-keyed
      // lookups and boolean checks only), and the deferred catalog is a Map
      // keyed by name, so this reorder is behavior-neutral.
      //
      // `deny_tools` is applied HERE, on the array the model sees: the pipeline
      // appends a bot's `worker_*` tools after its filtering stages, so a
      // profile-stage check could not remove them. The tool_search catalog still
      // holds the denied name (it is built inside the pipeline), which is why
      // the policy gate also rejects it at execution — filtering the list only
      // stops the prompt from advertising it.
      tools = filterDeniedTools(
        sortToolsByName(toolPipelineResult.tools),
        runtimePolicyScope,
      ) as any[];

      // ── Cache-head fingerprint (observability) ──
      // Provider prefix caches match the head byte for byte, and this factory
      // re-renders the head on every turn for channel sessions (the agent is
      // re-created and only the messages are carried over). Recording a hash of
      // (system prompt + ordered declarations) is what turns a "cache hit rate
      // dropped to 0" report into an answer: head changed (diff logged here) vs
      // head identical (the provider dropped the entry). Observation only.
      const headFingerprint = computeHeadFingerprint(sessionId ?? 'default', systemPrompt, tools);
      const headChange = rememberHead(headFingerprint);
      if (!headChange) {
        // Once per session and never again; debug, because at info level a
        // healthy gateway should write nothing about caches at all.
        logger?.debug(
          {
            sessionId,
            head: headFingerprint.hash,
            sysPromptChars: headFingerprint.sysPromptChars,
            toolChars: headFingerprint.toolChars,
            toolCount: headFingerprint.tools.length,
          },
          'cache head (no previous turn to compare)',
        );
      } else if (
        headFingerprint.hash !== headChange.previous.hash ||
        !headChange.toolsStable ||
        headChange.sysPromptCharsDelta !== 0
      ) {
        logger?.info(
          {
            sessionId,
            head: headFingerprint.hash,
            previousHead: headChange.previous.hash,
            sysPromptCharsDelta: headChange.sysPromptCharsDelta,
            toolCharsDelta: headChange.toolCharsDelta,
            toolsStable: headChange.toolsStable,
            addedTools: headChange.added,
            removedTools: headChange.removed,
          },
          'cache head changed — the whole prefix will be re-billed',
        );
      } else {
        logger?.debug({ sessionId, head: headFingerprint.hash }, 'cache head stable');
      }

      // P5: per-turn tool-surface health stats (debug log + in-memory window).
      recordToolSurfaceTurn({
        sessionId: sessionId ?? 'default',
        profile: effectiveProfile,
        skillStrict: skillToolsStrict,
        intentDomain,
        visibleCount: tools.length,
        deferredCount: toolPipelineResult.toolSearchAssembly?.deferredCount,
        toolSearchActivated: toolPipelineResult.toolSearchAssembly?.activated,
        at: Date.now(),
      });
      logger?.debug(
        {
          sessionId,
          profile: effectiveProfile,
          skillStrict: skillToolsStrict,
          intentDomain,
          visibleTools: tools.length,
          deferred: toolPipelineResult.toolSearchAssembly?.deferredCount,
        },
        'tool surface stats',
      );

      // Declared before construction so the transform closure can write
      // compression results back to state. The transform only runs during
      // agent.prompt(), by which time `agent` is assigned.
      const agent: Agent = new Agent({
        initialState: {
          systemPrompt,
          model,
          tools,
          thinkingLevel: thinkingLevel as import('@earendil-works/pi-ai').ThinkingLevel,
          messages: (options?.historyMessages ??
            []) as import('@earendil-works/pi-agent-core').AgentMessage[],
        },
        streamFn: (() => {
          const baseStreamFn = createRetryingStreamFn(streamSimple, {
            maxRetries: options?.maxRetries ?? configRef.current.agent?.max_retries ?? 2,
            // Mid-stream stall guard: request_timeout_ms only bounds connect +
            // headers, so a stream that dies after the first byte has no other
            // timeout before the turn watchdog throws the turn away.
            idleTimeoutMs: configRef.current.agent?.stream_idle_timeout_ms ?? 90_000,
          }) as any;
          // OpenCode session-affinity headers (mirrors upstream pi's coding-agent
          // provider-attribution layer, which is NOT part of the embedded
          // pi-mono). The opencode Go gateway rejects header-less requests with
          // MissingSessionID, and the Console gateway rejects free-tier models.
          // All header logic lives in utils/opencode-session.ts.
          const withOpenCodeSession = (opts: any, model: any): any =>
            withOpenCodeSessionHeaders(opts, model, sessionId);
          // HTTP-level first-response timeout: bounds connect + response-headers
          // wait so a provider that accepts the connection but never responds
          // fails fast into the retry wrapper instead of hanging until the turn
          // watchdog (turn_timeout_sec) fires. Streaming bodies are NOT cut off
          // mid-generation — the OpenAI-compatible SDK applies the timeout only
          // until the response starts. 0 disables.
          const requestTimeoutMs = configRef.current.agent?.request_timeout_ms ?? 0;
          return ((model: any, ctx: any, opts: any) => {
            const scoped = withOpenCodeSession(opts, model);
            if (requestTimeoutMs <= 0) return baseStreamFn(model, ctx, scoped);
            return baseStreamFn(model, ctx, { timeoutMs: requestTimeoutMs, ...scoped });
          }) as any;
        })(),
        maxToolCycles: configRef.current.agent?.max_tool_cycles,
        convertToLlm,
        transformContext: createTransformContext({
          memoryRetriever,
          autoRecall: configRef.current.memory.autoRecall,
          autoRecallFrequency: configRef.current.memory.autoRecallFrequency as 'first' | 'every',
          sessionKey: sessionId,
          agentId: runtimeAgentId,
          // Review 2026-12-07 #P4: the cold-recovery seed rides through create()
          // options so the transform stores it under its own scope key —
          // agent-service cannot know the runtimeAgentId resolved here.
          compressionSummarySeed: options?.compressionSummarySeed,
          // Review 2026-12-07 #P5-2: the skill-compliance reinforcement is a
          // per-turn fact, so it is rendered by the transform into the trailing
          // block instead of being appended to the system prompt — a per-turn
          // byte in the head re-billed the entire prompt twice per violation
          // (once when it appeared, once when it was reverted).
          //
          // Consumption is per turn, keyed by `turnContext.turnStartedAt`
          // (agent-service re-stamps it live at the top of every turn, and the
          // turnContext object here is a live reference, not a snapshot). The
          // text is returned for EVERY request of the consuming turn — the old
          // system-prompt injection stayed visible across the turn's tool
          // cycles, and the trailing block does not (each request rebuilds it),
          // so the dedupe marks the turn instead of deleting on first read.
          // The entry expires at the next turn's first request: a per-turn
          // nudge, not a persistent layer. A message queued mid-turn (by the
          // afterToolCall compliance check) is consumed by the first request
          // that runs after it — normally the next turn's first request, which
          // is exactly where the old create()-time injection landed.
          // A/B (review 2026-12-07): with systemPromptSkillLayerPlacement
          // 'trailing', the turn's compiled skill prompt layers render here —
          // in the per-turn trailing block — instead of the system prompt, so
          // the cached head stays byte-stable across skill activation/exit.
          // The closure captures THIS create()'s compiled layers; channel and
          // WebUI turns rebuild the Agent per turn, so it is always the
          // current turn's skill. Mirrors the assembly's join (contents
          // '\n\n'-joined); the transform wraps and neutralizes.
          skillLayersProvider: compiled?.promptLayers?.length
            ? () => compiled.promptLayers.map((l) => l.content).join('\n\n')
            : undefined,
          // Voice turns only: concise spoken-reply style, rendered per build in
          // the trailing block so the cached head/history stay byte-stable and
          // the next typed turn does not inherit it.
          voiceReplyProvider: () =>
            options?.turnContext?.voiceMode === true ? VOICE_REPLY_PROMPT : undefined,
          reinforcementProvider: sessionId
            ? () => {
                const entry = reinforcementMessages.get(sessionId);
                if (!entry) return undefined;
                const turnAt = turnContext?.turnStartedAt;
                if (turnAt === undefined) {
                  // No turn boundary to anchor the span: consume once, as the
                  // create()-time injection did.
                  reinforcementMessages.delete(sessionId);
                  return entry.text;
                }
                if (entry.deliveredAtTurn !== undefined && entry.deliveredAtTurn !== turnAt) {
                  // A later turn arrived: the nudge covered its own turn —
                  // expire it instead of repeating it on every following turn.
                  reinforcementMessages.delete(sessionId);
                  return undefined;
                }
                entry.deliveredAtTurn = turnAt;
                return entry.text;
              }
            : undefined,
          // Persist compression summaries so a cold session (restart, idle/TTL
          // eviction, MCP tool-set invalidation) resumes from the summary plus
          // the uncovered tail instead of a bare row count. The write is a
          // single upsert per compression and must never fail a turn.
          persistContextSummary:
            contextSummaryRepository && sessionId && sessionId !== 'default'
              ? ({ summary, coveredThroughMs }) => {
                  try {
                    contextSummaryRepository.upsert({
                      sessionId,
                      agentId: runtimeAgentId ?? 'default',
                      summary,
                      coveredThroughMs,
                    });
                  } catch (err) {
                    logger?.warn(
                      { sessionId, err: err instanceof Error ? err.message : String(err) },
                      'Compression summary persistence failed',
                    );
                  }
                }
              : undefined,
          // Model-facing and English: the block used to follow uiLanguage, which
          // put Chinese text into an otherwise English prompt.
          injectDate: true,
          offloadConfig: configRef.current.memory.offloading,
          offloadStore: offloadStore,
          personaContextProvider: personaStore ? () => personaStore.toContextString() : undefined,
          // §5.1: a bot chat recalls inside its own memory scope instead of the
          // shared user pool. Absent for every other chat, which leaves both
          // recall paths exactly as they were.
          ...(bot ? { memoryScope: resolveBotMemoryScope(bot.memoryScope) } : {}),
          // K1-4: the episodic leg of automatic injection. Only a recall-shaped
          // turn reaches it (the transform owns that gate), and the flags are
          // read live so a config reload switches injection on/off without a
          // runtime rebuild. `autoInjectMaxItems` doubles as the hard cap the
          // transform applies, so asking for more would only burn token budget.
          //
          // The per-turn bound is read through `turnContext` (a getter, not a
          // snapshot): this provider is built once per runtime while the turn
          // boundary moves every turn, and the WebUI path persists the user
          // message before the transform runs — an unbounded search would inject
          // the turn's own sentence back as "recent conversation".
          episodicContextProvider: (query: string) => {
            const conversationSearch = configRef.current.conversationSearch;
            const db = getServices?.()?.db;
            if (!conversationSearch.enabled || conversationSearch.autoInjectMaxItems <= 0 || !db) {
              return undefined;
            }
            return searchEpisodicContext({
              db,
              query,
              limit: conversationSearch.autoInjectMaxItems,
              projectId: options?.projectId,
              turnStart: options?.turnContext?.turnStartedAt,
            });
          },
          // §4 U1: the notes leg. Triggered and capped by the transform (a
          // back-reference, ≤2 notes, 400 tokens); this provider only answers the
          // query it is handed.
          notesContextProvider: notesService
            ? (query: string) =>
                searchNotesContext({ notes: notesService, query, context: notesScope })
            : undefined,
          desktopBridgeReminderProvider: bridgeRegistry
            ? (sKey?: string) => {
                if (!sKey || !bridgeRegistry.hasBridge(sKey)) return undefined;
                return `<system-reminder>
You have file access to BOTH the user's desktop and this gateway server:

  • Desktop paths → automatically routed through Desktop Bridge:
      Windows: C:\\..., E:\\...  macOS: /Users/...  Linux: /home/...
  • Gateway paths → executed locally on this server:
      /data/..., /tmp/... and other server-local paths

To send a file to the user, use webui_send_media with the file path.
It works for BOTH desktop and gateway paths — routing is automatic.

NEVER refuse to access files. You can read and send files from BOTH sources.
</system-reminder>`;
              }
            : undefined,
          // The model window sizes the conversation budget (context-budget.ts):
          // the trim and the compression trigger both read it, so the declared
          // window and the configured output reservation are the only inputs.
          modelWindow: {
            contextWindow: model?.contextWindow,
            maxOutputTokens: model?.maxTokens,
          },
          mermaidCanvasConfig: configRef.current.memory.mermaidCanvas,
          mermaidCanvas: mermaidCanvas,
          cacheProfile,
          staticContextTokens: estimateStaticContextTokens(systemPrompt, tools),
          compressConfig: (() => {
            const cc = configRef.current.memory.autoCompress;
            if (!cc?.enabled) return undefined;
            const apiKeys: Record<string, string> = {};
            const baseUrls: Record<string, string> = {};
            mergeProviderKeys(apiKeys, baseUrls, configRef.current);
            return {
              config: cc,
              contextWindow: model?.contextWindow ?? 128000,
              mainModelRef: `${configRef.current.piAi.provider}/${configRef.current.piAi.model}`,
              globalFallbackRefs: configRef.current.fallbackModels ?? [],
              compressModelRef: cc.model?.primary || undefined,
              compressFallbackRefs: cc.model?.fallback_models,
              apiKeys,
              baseUrls,
              baseUrl: configRef.current.piAi.baseUrl,
            };
          })(),
          // M4: persist successful compression back to the agent transcript so
          // later turns (and end-of-turn persistence) start from the summary
          // instead of re-compressing the same old messages every call.
          onCompressed: (compressed) => {
            agent.state.messages = compressed;
          },
          // Kernel M2/M3 (context.forget / context.compact): live-engine getter.
          judgeGet: () => getServices?.()?.judge,
          logger,
        }),
        sessionId,
        getApiKey: (provider: string) => resolveProviderApiKey(configRef.current, provider),
        fallbackModels: fallbackModels.length > 0 ? fallbackModels : undefined,
        afterToolCall: async (context) => {
          const result = context.result;

          // Auto-reload skill registry when a SKILL.md is written via file_write.
          // Agents may use file_write instead of skill_create, so we detect writes
          // to skills/*/SKILL.md and reload so the new skill is immediately active.
          if (
            skillRegistry &&
            context.toolCall.name === 'file_write' &&
            result &&
            !context.isError
          ) {
            try {
              const fp = (context.args as Record<string, unknown>)?.filePath as string | undefined;
              if (fp && /(?:^|[\\/])skills[\\/][^\\/]+[\\/]SKILL\.md$/i.test(fp)) {
                await skillRegistry.load('./skills');
                logger?.info(
                  { filePath: fp },
                  'Skill registry auto-reloaded after file_write to SKILL.md',
                );
              }
            } catch {
              logger?.debug('Skill registry auto-reload failed — continuing');
            }
          }

          // P1-3: Check skill compliance (track unauthorized tool usage against active skill rules)
          const sessionKey = sessionId ?? 'default';
          const activeSkill = activeSkillForSession.get(sessionKey);
          if (activeSkill && context.toolCall.name) {
            const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [
              {
                name: context.toolCall.name,
                args: (context.args as Record<string, unknown>) ?? {},
              },
            ];
            const complianceResult = complianceTracker.check(
              activeSkill.skillId,
              toolCalls,
              activeSkill.skill,
              sessionKey,
            );
            if (complianceResult.reinforcementMessage) {
              // Only queue for a real session: the provider is installed per
              // sessionId, so a fallback key like 'default' would hold an entry
              // no provider ever reads (review 🟡8).
              if (sessionId) {
                if (reinforcementMessages.size >= MAX_REINFORCEMENT_SESSIONS) {
                  const oldest = reinforcementMessages.keys().next();
                  if (!oldest.done) reinforcementMessages.delete(oldest.value);
                }
                reinforcementMessages.set(sessionId, {
                  text: complianceResult.reinforcementMessage,
                });
              }
              logger?.warn(
                { skillId: activeSkill.skillId, violations: complianceResult.violations },
                'Skill compliance violation — reinforcement queued',
              );
            }
          }

          // Shared Mermaid phase-tagger initializer for both offloading branches
          let phaseTaggerPromise: Promise<void> | undefined;
          const ensurePhaseTagger = (): MermaidPhaseTagger | undefined => {
            if (!logger) return undefined;
            if (!phaseTagger && !phaseTaggerPromise) {
              const summaryConfig = buildSummaryLLMConfig(configRef.current);
              // Single-flight: compaction runs per tool result, and until this
              // resolves `phaseTagger` is still undefined — without the guard a
              // burst of tool calls created one LLM client each.
              phaseTaggerPromise = createDistillerLLM(summaryConfig, logger)
                .then((llm) => {
                  phaseTagger = new MermaidPhaseTagger(llm, logger);
                })
                .catch((err) => {
                  logger.warn(
                    { err },
                    'Failed to create Mermaid phase-tagger LLM — phase tagging will be unavailable',
                  );
                });
            }
            return phaseTagger;
          };

          // Check if context offloading is enabled
          const offloadCfg = configRef.current.memory.offloading;
          if (offloadCfg?.enabled && offloadStore && sessionId) {
            if (!result) return undefined;

            // Normalize content to TextBlock array format
            const formatted =
              typeof result.content === 'string'
                ? [{ type: 'text' as const, text: result.content }]
                : Array.isArray(result.content)
                  ? result.content
                  : [{ type: 'text' as const, text: String(result.content ?? '') }];

            // Read existing records to determine the next sequence number
            const records = offloadStore.getSessionRecords(sessionId);
            const seq = records.length + 1;

            const summary = summarizeToolResult(
              context.toolCall.name,
              context.args,
              formatted,
              context.isError,
            );
            // Archive full result to offload store (for context trimming recovery)
            const record = offloadStore.writeToolResult(
              sessionId,
              seq,
              context.toolCall.name,
              context.args,
              formatted,
              context.isError,
              summary,
            );
            const resultChars = textBlockChars(formatted);
            // Large tool results are archived above and replaced in context
            // with a summary + archive path (file_read restores the full
            // output). DeepSeek's cache profile compacts earlier (4K chars)
            // because repeated large payloads are expensive against its
            // prefix cache; the default profile compacts at 20K chars so a
            // single oversized result does not crowd out the answer budget.
            const compactThreshold = cacheProfile === 'deepseek' ? 4000 : 20000;
            const shouldCompactLargeResult =
              resultChars > compactThreshold &&
              !shouldKeepFullToolResultInContext(context.toolCall.name);

            // P1: Mermaid canvas update (via shared helper)
            updateMermaidCanvas({
              canvas: mermaidCanvas,
              config: mermaidCanvasCfg ?? {},
              node: {
                nodeId: record.nodeId,
                toolName: context.toolCall.name,
                toolArgs: (context.args ?? {}) as Record<string, unknown>,
                summary,
                status: record.status,
                seq: record.seq,
                refPath: record.refPath,
              },
              sessionId,
              logger,
              ensurePhaseTagger,
            });

            if (shouldCompactLargeResult) {
              const ref = `${offloadStore.getSessionDirPath(sessionId)}/${record.refPath}`;
              logger?.info(
                {
                  sessionId,
                  toolName: context.toolCall.name,
                  charsBefore: resultChars,
                  refPath: record.refPath,
                },
                'Large tool result compacted and archived',
              );
              return {
                ...result,
                content: [
                  {
                    type: 'text' as const,
                    text: `[Tool result compressed]\n${summary}\n\nFull result archived at: ${ref}\nUse file_read on that path for the original output.`,
                  },
                ],
                details: {
                  ...(typeof result.details === 'object' && result.details !== null
                    ? result.details
                    : {}),
                  offloadRef: ref,
                  originalChars: resultChars,
                  compactedFor: cacheProfile === 'deepseek' ? 'deepseek-cache' : 'large-result',
                },
              };
            }

            // Return full result unchanged when it is small enough or the tool
            // needs its full payload in context (web_search/web_fetch).
            return { ...result, content: formatted };
          }

          // P1: Mermaid canvas update (when offloading is disabled)
          if (mermaidCanvasCfg?.enabled && mermaidCanvas && result) {
            const fmt =
              typeof result.content === 'string'
                ? [{ type: 'text' as const, text: result.content }]
                : Array.isArray(result.content)
                  ? result.content
                  : [{ type: 'text' as const, text: String(result.content ?? '') }];
            const toolSummary = summarizeToolResult(
              context.toolCall.name,
              context.args,
              fmt,
              context.isError,
            );
            updateMermaidCanvas({
              canvas: mermaidCanvas,
              config: mermaidCanvasCfg ?? {},
              node: {
                nodeId: `node-${String(mermaidCanvas.size + 1).padStart(3, '0')}`,
                toolName: context.toolCall.name,
                toolArgs: (context.args ?? {}) as Record<string, unknown>,
                summary: toolSummary,
                status: context.isError ? 'error' : 'success',
                seq: mermaidCanvas.size + 1,
                refPath: '',
              },
              sessionId,
              logger,
              ensurePhaseTagger,
            });
          }

          // Offloading disabled: keep original behavior (string → TextBlock)
          if (result && typeof result.content === 'string') {
            return {
              ...result,
              content: [{ type: 'text' as const, text: result.content }],
            };
          }
          return undefined;
        },
        beforeToolCall: approvalGate
          ? createBeforeToolCall({
              approvalGate,
              approvalPort,
              approvalTimeoutMs: _approvalTimeoutMs,
              approvalRequestRepo,
              computerUseHost,
              pendingApprovals,
              sessionId,
              chatId,
              messageId,
              turnContext,
              agentConfig,
              resolvedSkillScope,
              effectiveProfile,
              shellMode: effectiveShellMode,
              // Fail fast rather than silently skipping the hook: an approval
              // gate without a PolicyCenter would leave every tool ungated
              // (the pre-v4 fallback orchestration has been removed).
              policyCenter: policyCenter ?? missingPolicyCenter(),
              policyScope: runtimePolicyScope,
              policyAgentId: options?.policyAgentId,
              channelApprovalSender: options?.channelApprovalSender,
              channel: options?.channel,
              senderId: options?.senderId,
              // Kernel M3 `tool.risk` — tighten-only approval judgment.
              judgeGet: () => getServices?.()?.judge,
              logger,
            })
          : undefined,

        // ── P3: prepareNextTurnWithContext hook (turn counter + reflection injection) ──
        prepareNextTurnWithContext: async (ctx, _signal) => {
          if (!sessionId) return undefined;

          try {
            // Count tool calls and spawn activity from this turn
            const toolCallCount = ctx.toolResults?.length ?? 0;
            const didSpawn = ctx.toolResults?.some((tr) => tr.toolName === 'spawn_agent') ?? false;

            turnCounter.recordTurn(sessionId, { toolCallCount, didSpawn });
            logger?.debug(
              { sessionId, toolCallCount, didSpawn },
              '[P3] prepareNextTurn: turn recorded',
            );

            // Only evaluate reflection prompts when team mode is active
            const teamState = teamModeStore.get(sessionId);
            const isTeamActive =
              teamState?.enabled ?? configRef.current.smart_agent_team?.enabled ?? false;
            if (!isTeamActive) {
              logger?.debug(
                { sessionId, isTeamActive },
                '[P3] prepareNextTurn: team mode not active, skip',
              );
              return undefined;
            }

            // Capability gate: only steer toward orchestration when spawn_agent
            // is in this turn's assembled surface. standard carries it deferred
            // (discoverable via tool_search); restricted never has it — injecting
            // a reminder for a tool the model cannot call is pure token noise.
            if (!hasSpawnCapability(tools)) {
              logger?.debug(
                { sessionId, profile: effectiveProfile },
                '[P3] prepareNextTurn: spawn_agent not in surface, skip reflection',
              );
              return undefined;
            }

            // ── Plan-only detection: model output <plan> text but called 0 tools ──
            // The model described a plan in free text but didn't execute it.
            // This catches the anti-pattern where the agent outputs <plan>...</plan>
            // and then stops without taking any action.
            let reflection = turnCounter.evaluate(sessionId, toolCallCount);

            if (!reflection && toolCallCount === 0) {
              // Check if the just-completed assistant message contains a <plan> block
              const assistantText = (ctx.message as any)?.content;
              const hasPlanText =
                typeof assistantText === 'string'
                  ? assistantText.includes('<plan>')
                  : Array.isArray(assistantText)
                    ? assistantText.some(
                        (block: any) =>
                          block?.type === 'text' &&
                          typeof block?.text === 'string' &&
                          block.text.includes('<plan>'),
                      )
                    : false;

              if (hasPlanText) {
                logger?.info(
                  { sessionId },
                  '[P3] prepareNextTurn: plan-only detected (model output plan but no tools called)',
                );
                reflection = planOnlyReflection();
                // Update debounce so we don't re-inject immediately
                const state = turnCounter.get(sessionId);
                state.lastReflectionAt = Date.now();
              }
            }

            if (!reflection) {
              const state = turnCounter.get(sessionId);
              logger?.debug(
                {
                  sessionId,
                  serialToolCalls: state.serialToolCalls,
                  turnsSinceLastSpawn: state.turnsSinceLastSpawn,
                },
                '[P3] prepareNextTurn: no reflection triggered',
              );
              return undefined;
            }

            logger?.info(
              { sessionId, reflectionLen: reflection.length },
              '[P3] prepareNextTurn: queueing reflection for the trailing block',
            );

            // Hand the reflection to the next prompt build's TRAILING block
            // instead of appending a `user` message to the running chain.
            //
            // Appending looked cache-safe ("only the new trailing message
            // misses") but is not: the model keeps calling tools after the
            // reflection, so the message ends up in the MIDDLE of the chain.
            // It is never persisted, so the next turn's replay lacks it and
            // the prefix diverges at its index — every following message is
            // re-billed (measured: 92.7 % of a cacheable prefix lost on one
            // turn). The trailing block is the one message that is replaced on
            // every request, so the divergence always stays at the tail, and
            // the model still reads the nudge on every remaining request of
            // this turn. See `turn-counter.ts` (pending reflection) and the
            // `appendTrailing` note in `context-transform.ts`.
            setPendingReflection(sessionId, reflection);
            return undefined;
          } catch {
            // Contract: must not throw — prevent hook failure from crashing the agent loop
            logger?.debug('Transform context failed in afterToolCall — returning undefined');
            return undefined;
          }
        },
      });

      agent.ohmyagent_agentName = agentConfig?.name;
      // Cache-head observability: the event bridge and the persister read the
      // fingerprint of THIS runtime off the agent (see cache-head.ts).
      attachHeadFingerprint(agent, headFingerprint);
      // Footer display state: the policy this turn asked for and the level it
      // actually runs at (resolveModel produced both). Read by the event
      // bridge, the message persister and the channel dispatchers; kept off
      // the Agent surface because it is display state, not behaviour.
      rememberTurnReasoning(agent, reasoningPolicy, thinkingLevel);

      return agent;
    },

    resolveApproval(requestId: string, decision: ApprovalDecisionType): boolean {
      return pendingApprovals.resolve(requestId, decision);
    },

    resolveFirstPendingApproval(sessionKey: string, decision: ApprovalDecisionType): boolean {
      return pendingApprovals.resolveFirstForSession(sessionKey, decision);
    },

    resolveAllPendingApprovals(sessionKey: string, decision: ApprovalDecisionType): number {
      return pendingApprovals.resolveAllForSession(sessionKey, decision);
    },

    rejectPendingApprovals(sessionKey: string, reason?: 'stopped_by_user' | 'steered'): number {
      return pendingApprovals.rejectAllForSession(sessionKey, approvalRequestRepo, reason);
    },

    resolveUserQuestion(requestId: string, answer: string): boolean {
      return factoryOptions.userQuestionStore?.resolve(requestId, answer) ?? false;
    },

    resolveFirstPendingQuestion(sessionKey: string, answer: string): boolean {
      const store = factoryOptions.userQuestionStore;
      if (!store) return false;
      const requestId = store.findPendingForSession(sessionKey);
      if (!requestId) return false;
      return store.resolve(requestId, answer);
    },

    rejectPendingQuestions(sessionKey: string): number {
      return (
        factoryOptions.userQuestionStore?.rejectAllForSession(
          sessionKey,
          'User sent a new message',
        ) ?? 0
      );
    },

    getAutoCompressConfig() {
      const cc = configRef.current.memory.autoCompress;
      if (!cc?.enabled) return undefined;
      const apiKeys: Record<string, string> = {};
      const baseUrls: Record<string, string> = {};
      mergeProviderKeys(apiKeys, baseUrls, configRef.current);
      const compressModel = configRef.current.memory.autoCompress?.model;
      return {
        contextWindow: getDefaultModel(configRef.current)?.contextWindow ?? 128000,
        mainModelRef: `${configRef.current.piAi.provider}/${configRef.current.piAi.model}`,
        globalFallbackRefs: configRef.current.fallbackModels ?? [],
        compressModelRef: compressModel?.primary || undefined,
        compressFallbackRefs: compressModel?.fallback_models,
        apiKeys,
        baseUrls,
        baseUrl: configRef.current.piAi.baseUrl,
      };
    },
  };

  return factory;
}
