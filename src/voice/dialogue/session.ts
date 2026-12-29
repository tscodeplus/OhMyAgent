/**
 * Foreground dialogue session controller.
 *
 * Owns the per-call dialogue state: the current task status streamed from
 * semantic events, recent completed-digest context, the semantic narrator, the
 * spoken digest writer, interruption-intent classification, status answers and
 * deterministic quick acknowledgements. All LLM paths degrade to localized
 * templates or `null`; nothing here throws into the voice call pipeline.
 */

import type { AppConfig } from '../../app/types.js';
import { dialogueSectionSchema, type DialogueStyle, type VoiceConfig } from '../config.js';
import { classifyToolFiller, resolveFillerLanguage, type FillerLanguage } from '../filler.js';
import type { VoiceLogger } from '../types.js';
import { extractTaskFacts, validateSpokenFacts } from './facts.js';
import { classifyDialogueIntent } from './intent.js';
import { createDialogueLlm } from './llm.js';
import { TaskNarrator } from './narrator.js';
import { dialogueStyleGuidance } from './style.js';
import type {
  DialogueContextEntry,
  DialogueLlm,
  DialogueLlmRequest,
  DialogueStatus,
  IntentResult,
  NarrationMeta,
  SemanticEvent,
  StatusAnswer,
  TaskDigest,
} from './types.js';
import { writeSpokenDigest, type WriteDigestResult } from './writer.js';

const MAX_CONTEXT_ENTRIES = 8;
const NARRATOR_CONTEXT_ENTRIES = 3;
const STATUS_CONTEXT_ENTRIES = 8;
const STATUS_LLM_TIMEOUT_MS = 3000;
const STATUS_LLM_MAX_TOKENS = 160;
const STATUS_LLM_TEMPERATURE = 0.4;
const DEFAULT_NARRATION_SUPPRESS_MS = 2000;

export type QuickAckKind = 'status' | 'steer' | 'abort' | 'backchannel';

export interface DialogueSessionOptions {
  voiceConfig: VoiceConfig;
  language: string;
  getAppConfig?: () => AppConfig;
  /** Injected primary fast LLM (tests). */
  llm?: DialogueLlm;
  /** Injected spoken-digest writer LLM (tests). */
  writerLlm?: DialogueLlm;
  logger?: VoiceLogger;
  onNarration: (text: string, meta: NarrationMeta) => void;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

type ToolCategory =
  | 'tool_search'
  | 'tool_shell'
  | 'tool_screen'
  | 'tool_file'
  | 'tool_memory'
  | 'tool_media'
  | 'tool_generic';

const TOOL_CATEGORY_SET: ReadonlySet<string> = new Set([
  'tool_search',
  'tool_shell',
  'tool_screen',
  'tool_file',
  'tool_memory',
  'tool_media',
  'tool_generic',
]);

const TOOL_CATEGORY_LABELS: Record<FillerLanguage, Record<ToolCategory, string>> = {
  'zh-CN': {
    tool_search: '资料查询',
    tool_shell: '命令执行',
    tool_screen: '屏幕操作',
    tool_file: '文件查看',
    tool_memory: '记录查询',
    tool_media: '图片处理',
    tool_generic: '当前步骤处理',
  },
  en: {
    tool_search: 'searching',
    tool_shell: 'running a command',
    tool_screen: 'checking the screen',
    tool_file: 'reading files',
    tool_memory: 'checking the notes',
    tool_media: 'checking the image',
    tool_generic: 'working on the current step',
  },
};

const QUICK_ACK_TEXTS: Record<FillerLanguage, Record<QuickAckKind, string>> = {
  'zh-CN': {
    status: '我看一下现在到哪了。',
    steer: '好，我调整一下。',
    abort: '好，我停下。',
    backchannel: '嗯，我在。',
  },
  en: {
    status: 'Let me check where things are.',
    steer: 'Okay, adjusting that.',
    abort: 'Okay, stopping.',
    backchannel: "Mm-hmm, I'm here.",
  },
};

const INACTIVE_STATUS_TEXTS: Record<FillerLanguage, string> = {
  'zh-CN': '现在没有在跑的任务。',
  en: 'Nothing is running right now.',
};

const STATUS_ANSWER_SYSTEM_PROMPT = `You are the spoken status voice of a voice assistant. A task is running and the user asked about it.
Rules:
- Reply in the language named in the request (for example zh-CN or en), in one or two short conversational sentences.
- Only restate facts present in the status and recent context. Never invent progress, results, numbers, paths, or names.
- Never mention internal tool names, tool arguments, raw logs, code, URLs, or Markdown.
- Never predict or estimate remaining time. Never say "almost", "soon", "just a moment", "very soon" or similar.
- Use recent context only for continuity; do not repeat it unnecessarily.
- Output plain spoken text only: no quotes, no JSON, no list markers.`;

const PREDICTION_ZH_RE =
  /马上|快好了|快了|很快|立刻|稍等|稍候|稍后|片刻|一会儿|就快|即将|这就好|还需要[一二几]?点?时间|再等|等一下|等我一下/u;
const PREDICTION_EN_RE =
  /\b(almost|soon|shortly|momentarily|any second|any moment|just a (?:second|moment)|one (?:second|moment)|in a moment|right away|hang on|hold on|give me a (?:second|moment)|a few (?:seconds|moments)|wait a (?:second|moment)|nearly (?:done|finished|there))\b/i;

const MARKDOWN_OR_URL_RE =
  /\*\*|__|`|^\s*#{1,6}\s|^\s*[-*+]\s|^\s*\d+[.)]\s|\[[^\]]*\]\([^)]*\)|https?:\/\/|www\./i;

function normalizeLanguage(language: string | undefined): string {
  return typeof language === 'string' && language.trim() ? language.trim() : 'zh-CN';
}

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function categoryOfTool(toolName: string | undefined): ToolCategory {
  const key = classifyToolFiller(toolName);
  return TOOL_CATEGORY_SET.has(key) ? (key as ToolCategory) : 'tool_generic';
}

function categoryLabel(toolName: string | undefined, lang: FillerLanguage): string {
  return TOOL_CATEGORY_LABELS[lang][categoryOfTool(toolName)];
}

function uniqueCategoryLabels(tools: readonly string[], lang: FillerLanguage): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const toolName of tools) {
    const label = categoryLabel(toolName, lang);
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

function formatToolWithCategory(toolName: string, lang: FillerLanguage): string {
  return `${toolName} (${categoryLabel(toolName, lang)})`;
}

function elapsedSeconds(elapsedMs: number | undefined): number | undefined {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 1000) {
    return undefined;
  }
  return Math.floor(elapsedMs / 1000);
}

function formatElapsedForPrompt(elapsedMs: number | undefined): string {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return '(unknown)';
  }
  const ms = Math.trunc(elapsedMs);
  const secs = elapsedSeconds(ms);
  return secs === undefined ? `${ms} ms` : `${ms} ms (${secs} s)`;
}

function formatContextEntries(entries: readonly DialogueContextEntry[]): string {
  if (entries.length === 0) return '(none)';
  return entries
    .map((entry, index) => {
      const fields = [`#${index + 1}`, `status: ${oneLine(entry.status)}`];
      fields.push(`user: ${oneLine(entry.userText)}`);
      if (entry.spoken) fields.push(`spoken: ${oneLine(entry.spoken)}`);
      if (entry.followUp) fields.push(`followUp: ${oneLine(entry.followUp)}`);
      return `- ${fields.join(' | ')}`;
    })
    .join('\n');
}

function buildStatusGroundingText(args: {
  status: DialogueStatus;
  question: string;
  recent: readonly DialogueContextEntry[];
  lang: FillerLanguage;
}): string {
  const { status, question, recent, lang } = args;
  const tools = Array.isArray(status.activeTools) ? status.activeTools : [];
  const activeTools =
    tools.length > 0
      ? tools.map((name) => formatToolWithCategory(name, lang)).join(', ')
      : '(none)';
  const lastFinished = status.lastFinishedTool
    ? formatToolWithCategory(status.lastFinishedTool, lang)
    : '(none)';
  const lines = [
    `userRequest: ${oneLine(status.userText)}`,
    `phase: ${oneLine(status.phase) || '(none)'}`,
    `activeTools: ${activeTools}`,
    `lastFinishedTool: ${lastFinished}`,
    `progressSummary: ${oneLine(status.progressSummary) || '(none)'}`,
    `elapsed: ${formatElapsedForPrompt(status.elapsedMs)}`,
    `question: ${oneLine(question)}`,
    'context:',
    formatContextEntries(recent),
  ];
  return lines.join('\n');
}

function buildStatusPrompt(args: {
  language: string;
  status: DialogueStatus;
  question: string;
  recent: readonly DialogueContextEntry[];
  lang: FillerLanguage;
}): string {
  const { language, status, question, recent, lang } = args;
  const tools = Array.isArray(status.activeTools) ? status.activeTools : [];
  const activeTools =
    tools.length > 0
      ? tools.map((name) => formatToolWithCategory(name, lang)).join(', ')
      : '(none)';
  const lastFinished = status.lastFinishedTool
    ? formatToolWithCategory(status.lastFinishedTool, lang)
    : '(none)';
  return [
    `Target language: ${language}`,
    '',
    "User's question about the current task:",
    '"""',
    oneLine(question),
    '"""',
    '',
    'Current status:',
    `- User request: ${oneLine(status.userText) || '(none)'}`,
    `- Phase: ${oneLine(status.phase) || '(none)'}`,
    `- Active tools: ${activeTools}`,
    `- Last finished tool: ${lastFinished}`,
    `- Progress summary: ${oneLine(status.progressSummary) || '(none)'}`,
    `- Elapsed time: ${formatElapsedForPrompt(status.elapsedMs)}`,
    '',
    'Recent context (for continuity only):',
    formatContextEntries(recent),
    '',
    'Instructions:',
    `- Answer the question in ${language} in one or two short conversational sentences.`,
    '- Only restate facts from the status and recent context; never invent progress, results, numbers, paths, or names.',
    '- Do not mention tool names, tool arguments, raw logs, code, URLs, or Markdown.',
    '- Do not predict or estimate remaining time; never say "almost", "soon", or similar.',
    '- Output plain spoken text only.',
  ].join('\n');
}

function buildStatusTemplate(status: DialogueStatus, lang: FillerLanguage): string {
  const tools = Array.isArray(status.activeTools) ? status.activeTools : [];
  const activeLabels = uniqueCategoryLabels(tools, lang);
  const lastLabel = status.lastFinishedTool
    ? categoryLabel(status.lastFinishedTool, lang)
    : undefined;
  const secs = elapsedSeconds(status.elapsedMs);

  if (lang === 'zh-CN') {
    const parts: string[] = ['还在处理'];
    if (lastLabel) parts.push(`刚做完${lastLabel}`);
    if (activeLabels.length > 0) parts.push(`现在在${activeLabels.join('、')}`);
    let sentence = `${parts.join('，')}。`;
    if (secs !== undefined) sentence += `已经处理了 ${secs} 秒。`;
    return sentence;
  }

  const parts: string[] = ['Still working on it'];
  if (lastLabel) parts.push(`finished ${lastLabel}`);
  if (activeLabels.length > 0) parts.push(`now ${activeLabels.join(' and ')}`);
  let sentence = `${parts.join(', ')}.`;
  if (secs !== undefined) {
    sentence +=
      secs === 1 ? ' It has been 1 second so far.' : ` It has been ${secs} seconds so far.`;
  }
  return sentence;
}

function stripStatusWrappers(raw: string): string {
  let text = raw.replace(/^\uFEFF/, '').trim();
  const fence = text.match(/^```(?:[^\r\n]*\r?\n)?([\s\S]*?)\r?\n?```$/);
  if (fence) text = fence[1]!.trim();
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['「', '」'],
    ['**', '**'],
    ['__', '__'],
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of pairs) {
      if (
        text.length >= open.length + close.length &&
        text.startsWith(open) &&
        text.endsWith(close)
      ) {
        const body = text.slice(open.length, text.length - close.length).trim();
        if (!body) continue;
        text = body;
        changed = true;
      }
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

function matchesPrediction(text: string): boolean {
  return PREDICTION_ZH_RE.test(text) || PREDICTION_EN_RE.test(text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionsRawToolName(text: string, toolNames: readonly string[]): boolean {
  for (const toolName of toolNames) {
    const trimmed = oneLine(toolName);
    if (trimmed.length < 3) continue;
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(trimmed)}($|[^A-Za-z0-9_])`, 'i');
    if (re.test(text)) return true;
  }
  return false;
}

function isStatusAnswerGrounded(text: string, groundingText: string): boolean {
  const groundingFacts = extractTaskFacts(groundingText);
  const validation = validateSpokenFacts(text, groundingFacts, groundingText);
  if (!validation.ok) return false;
  const answerFacts = extractTaskFacts(text);
  for (const number of answerFacts.numbers) {
    if (!groundingFacts.numbers.includes(number)) return false;
  }
  for (const file of answerFacts.files) {
    if (!groundingFacts.files.includes(file)) return false;
  }
  return true;
}

/**
 * DialogueSession is the foreground controller for one voice call. It is
 * stateful across turns (recent context) and owns the TaskNarrator.
 */
export class DialogueSession {
  readonly microAckEnabled: boolean;
  readonly microAckMaxDelayMs: number;

  private readonly language: string;
  private readonly style: DialogueStyle;
  private readonly lang: FillerLanguage;
  private readonly logger?: VoiceLogger;
  private readonly now: () => number;
  private readonly onNarration: (text: string, meta: NarrationMeta) => void;
  private readonly llm: DialogueLlm | null;
  private readonly writerLlm: DialogueLlm | null;
  private readonly writerEnabled: boolean;
  private readonly maxSpeakChars: number;
  private readonly digestTimeoutMs: number;
  private readonly narrator: TaskNarrator;

  private status: DialogueStatus = {
    active: false,
    activeTools: [],
    narrationCount: 0,
  };
  private readonly context: DialogueContextEntry[] = [];
  private readonly activeCalls = new Map<string, string>();
  private activeCallCounter = 0;
  private turnStartedAt?: number;
  private narrationMutedUntil = 0;
  private disposed = false;

  constructor(options: DialogueSessionOptions) {
    this.language = normalizeLanguage(options?.language);
    this.lang = resolveFillerLanguage(this.language);
    this.logger = options?.logger;
    this.now = typeof options?.now === 'function' ? options.now : () => Date.now();
    this.onNarration = typeof options?.onNarration === 'function' ? options.onNarration : () => {};

    const voiceConfig = options?.voiceConfig;
    const dialogue = voiceConfig?.dialogue ?? dialogueSectionSchema.parse({});
    this.style = dialogue.style;
    const fallbackModelRef =
      typeof voiceConfig?.voiceModelRef === 'string' ? voiceConfig.voiceModelRef.trim() : '';
    const configuredPrimary = dialogue.modelRef.trim();
    const configuredWriter = dialogue.writer.modelRef.trim();
    const primaryRef = configuredPrimary || fallbackModelRef;
    const writerRef = configuredWriter || configuredPrimary || fallbackModelRef;

    if (options?.llm) {
      this.llm = options.llm;
    } else if (options?.getAppConfig) {
      this.llm = createDialogueLlm({
        getAppConfig: options.getAppConfig,
        modelRef: primaryRef,
        logger: options.logger,
      });
    } else {
      this.llm = null;
    }

    if (options?.writerLlm) {
      this.writerLlm = options.writerLlm;
    } else if (options?.getAppConfig && dialogue.writer.enabled) {
      this.writerLlm = createDialogueLlm({
        getAppConfig: options.getAppConfig,
        modelRef: writerRef,
        logger: options.logger,
      });
    } else {
      this.writerLlm = null;
    }

    this.writerEnabled = dialogue.writer.enabled;
    this.maxSpeakChars = dialogue.digest.maxSpeakChars;
    this.digestTimeoutMs = dialogue.digest.timeoutMs;
    this.microAckEnabled = dialogue.microAck.enabled;
    this.microAckMaxDelayMs = dialogue.microAck.maxDelayMs;

    options?.logger?.info?.('voice dialogue brain ready', {
      primaryModel: primaryRef || '(runtime default)',
      writerModel: writerRef || '(runtime default)',
      writerEnabled: dialogue.writer.enabled,
      digestTimeoutMs: dialogue.digest.timeoutMs,
    });

    const narration = dialogue.narration;
    this.narrator = new TaskNarrator({
      llm: this.llm,
      language: this.language,
      style: this.style,
      enabled: narration.enabled,
      minIntervalMs: narration.minIntervalMs,
      maxPerTurn: narration.maxPerTurn,
      requireGrounding: narration.requireGrounding,
      allowPrediction: narration.allowPrediction,
      onNarration: (text, meta) => this.handleNarration(text, meta),
      getContext: () => ({
        userText: this.status.userText,
        recent: this.context.slice(-NARRATOR_CONTEXT_ENTRIES),
      }),
      logger: options?.logger,
    });
  }

  /**
   * Start a new task turn. Idempotent while the same turn id is already
   * active. Resets the narrator, elapsed clock and narration mute window while
   * preserving recent completed-digest context.
   */
  beginTurn(turnId: string, userText: string): void {
    if (this.disposed) return;
    if (this.status.active && this.status.turnId === turnId) return;
    const id = typeof turnId === 'string' ? turnId : '';
    const request = typeof userText === 'string' ? userText : '';
    this.activeCalls.clear();
    this.activeCallCounter = 0;
    this.status = {
      active: true,
      turnId: id,
      userText: request,
      activeTools: [],
      elapsedMs: 0,
      narrationCount: 0,
    };
    this.turnStartedAt = this.now();
    this.narrationMutedUntil = 0;
    this.narrator.resetTurn(id, request);
  }

  handleEvent(evt: SemanticEvent): void {
    if (this.disposed || !evt || typeof evt !== 'object') return;

    if (evt.type === 'task.started') {
      if (this.status.active && this.status.turnId === evt.turnId) return;
      this.beginTurn(evt.turnId, evt.userText);
      return;
    }

    if (!this.status.active) return;
    const eventTurnId = this.eventTurnId(evt);
    if (
      eventTurnId !== undefined &&
      this.status.turnId !== undefined &&
      eventTurnId !== this.status.turnId
    ) {
      return;
    }

    const now = this.now();
    const elapsed = this.turnStartedAt === undefined ? 0 : Math.max(0, now - this.turnStartedAt);
    this.status.elapsedMs = elapsed;

    switch (evt.type) {
      case 'phase.changed': {
        if (typeof evt.phase === 'string' && evt.phase) this.status.phase = evt.phase;
        return;
      }
      case 'tool.started': {
        this.startActiveTool(evt.toolName, evt.toolCallId);
        this.narrator.handleEvent(evt);
        return;
      }
      case 'tool.progress': {
        if (typeof evt.summary === 'string' && evt.summary) {
          this.status.progressSummary = evt.summary;
        }
        this.narrator.handleEvent(evt);
        return;
      }
      case 'tool.finished': {
        this.finishActiveTool(evt.toolName, evt.toolCallId);
        if (typeof evt.toolName === 'string' && evt.toolName) {
          this.status.lastFinishedTool = evt.toolName;
        }
        const summary = typeof evt.resultSummary === 'string' ? evt.resultSummary.trim() : '';
        if (summary) this.status.progressSummary = summary;
        else delete this.status.progressSummary;
        this.narrator.handleEvent(evt);
        return;
      }
      case 'task.digest': {
        if (!evt.digest || typeof evt.digest !== 'object') return;
        this.markTaskTerminal();
        return;
      }
      case 'task.failed': {
        this.status.elapsedMs = elapsed;
        this.markTaskTerminal();
        return;
      }
      case 'task.aborted': {
        this.status.elapsedMs = elapsed;
        this.markTaskTerminal();
        return;
      }
      default:
        return;
    }
  }

  /**
   * Generate and attach the spoken digest for a completed task. Context
   * records the completed digest once per turn id even when the writer is
   * unavailable or fails; `spoken`/`followUp` are only added when the writer
   * returns a validated result. Deterministic `digest.facts` are never touched.
   */
  async writeDigest(input: {
    digest: TaskDigest;
    screenText: string;
    userText: string;
  }): Promise<WriteDigestResult | null> {
    if (this.disposed) return null;
    const digest = input.digest;
    if (!digest || typeof digest !== 'object') return null;
    const userText =
      typeof input.userText === 'string' && input.userText.length > 0
        ? input.userText
        : (this.status.userText ?? '');
    const screenText = typeof input.screenText === 'string' ? input.screenText : '';

    let result: WriteDigestResult | null = null;
    if (digest.status === 'success' && this.writerEnabled && this.writerLlm) {
      result = await writeSpokenDigest({
        llm: this.writerLlm,
        language: this.language,
        style: this.style,
        userText,
        finalText: screenText,
        facts: digest.facts ?? { files: [], numbers: [] },
        context: this.context.slice(-MAX_CONTEXT_ENTRIES),
        maxChars: this.maxSpeakChars,
        timeoutMs: this.digestTimeoutMs,
        logger: this.logger,
      });
      if (this.disposed) return null;
      if (result) {
        digest.spoken = result.spoken;
        if (result.followUp) digest.followUp = result.followUp;
      }
    }

    this.appendContextEntry({
      turnId: digest.turnId,
      userText,
      status: digest.status,
      ...(result ? { spoken: result.spoken } : {}),
      ...(result?.followUp ? { followUp: result.followUp } : {}),
    });
    return result;
  }

  classifyInterruption(
    text: string,
    opts: { pendingQuestion?: boolean; pendingApproval?: boolean } = {},
  ): IntentResult {
    return classifyDialogueIntent(text, {
      language: this.language,
      activeTurn: this.status.active,
      pendingQuestion: opts.pendingQuestion,
      pendingApproval: opts.pendingApproval,
    });
  }

  /**
   * Answer a status question. If a primary LLM is available and a task is
   * active, the LLM answer is validated for grounding/prediction/shape and
   * falls back to a deterministic localized template; when no task is active
   * the localized "nothing running" template is returned directly.
   */
  async answerStatusQuery(userText: string): Promise<StatusAnswer> {
    const status = this.getStatus();
    if (!status.active) {
      return { text: INACTIVE_STATUS_TEXTS[this.lang], source: 'template' };
    }

    if (this.llm && !this.disposed) {
      const question = typeof userText === 'string' ? userText : '';
      const recent = this.context.slice(-STATUS_CONTEXT_ENTRIES);
      const groundingText = buildStatusGroundingText({
        status,
        question,
        recent,
        lang: this.lang,
      });
      const prompt = buildStatusPrompt({
        language: this.language,
        status,
        question,
        recent,
        lang: this.lang,
      });
      const raw = await this.completeWithTimeout(this.llm, {
        system: `${STATUS_ANSWER_SYSTEM_PROMPT}\n${dialogueStyleGuidance(this.style)}`,
        prompt,
        maxTokens: STATUS_LLM_MAX_TOKENS,
        temperature: STATUS_LLM_TEMPERATURE,
        timeoutMs: STATUS_LLM_TIMEOUT_MS,
      });
      if (!this.disposed && typeof raw === 'string') {
        const answer = stripStatusWrappers(raw);
        if (this.isAcceptableStatusAnswer(answer, status, groundingText)) {
          return { text: answer, source: 'llm' };
        }
      }
    }

    return { text: buildStatusTemplate(status, this.lang), source: 'template' };
  }

  /**
   * Deterministic localized micro-acknowledgement copy. Whether/when to speak
   * it is decided by the caller using `microAckEnabled` / `microAckMaxDelayMs`.
   */
  quickAckText(kind: QuickAckKind): string {
    const copy = QUICK_ACK_TEXTS[this.lang];
    return copy[kind] ?? copy.backchannel;
  }

  /**
   * Drop narrations emitted during the next `durationMs` (default 2000ms)
   * instead of queueing them; used so status/quick-ack speech is not stepped on
   * by a narrator line generated for the same moment.
   */
  suppressNarrations(durationMs: number = DEFAULT_NARRATION_SUPPRESS_MS): void {
    const ms =
      typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
        ? Math.floor(durationMs)
        : 0;
    this.narrationMutedUntil = this.now() + ms;
  }

  /** Alias of `suppressNarrations` matching the implementation contract name. */
  markNarrationSuppressed(durationMs: number = DEFAULT_NARRATION_SUPPRESS_MS): void {
    this.suppressNarrations(durationMs);
  }

  getStatus(): DialogueStatus {
    const elapsedMs =
      this.status.active && this.turnStartedAt !== undefined
        ? Math.max(0, this.now() - this.turnStartedAt)
        : this.status.elapsedMs;
    return {
      ...this.status,
      activeTools: [...this.status.activeTools],
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      narrationCount: this.narrator.count,
    };
  }

  isTaskActive(): boolean {
    return this.status.active;
  }

  getContext(): DialogueContextEntry[] {
    return this.context.map((entry) => ({ ...entry }));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.narrator.dispose();
  }

  private handleNarration(text: string, meta: NarrationMeta): void {
    if (this.disposed) return;
    if (this.now() < this.narrationMutedUntil) return;
    try {
      this.onNarration(text, meta);
    } catch (err) {
      this.logger?.warn?.('dialogue session narration sink failed', err);
    }
  }

  private eventTurnId(evt: SemanticEvent): string | undefined {
    switch (evt.type) {
      case 'task.digest':
        return evt.digest?.turnId;
      default:
        return evt.turnId;
    }
  }

  private markTaskTerminal(): void {
    if (this.turnStartedAt !== undefined) {
      this.status.elapsedMs = Math.max(0, this.now() - this.turnStartedAt);
    }
    this.status.active = false;
    this.status.activeTools = [];
    this.activeCalls.clear();
    this.narrator.endTurn();
  }

  private startActiveTool(toolName: string, toolCallId?: string): void {
    const name = typeof toolName === 'string' ? toolName : '';
    const key =
      typeof toolCallId === 'string' && toolCallId.length > 0
        ? `id:${toolCallId}`
        : `name:${name}:${++this.activeCallCounter}`;
    this.activeCalls.set(key, name);
    this.syncActiveTools();
  }

  private finishActiveTool(toolName: string, toolCallId?: string): void {
    const name = typeof toolName === 'string' ? toolName : '';
    let removed = false;
    if (typeof toolCallId === 'string' && toolCallId.length > 0) {
      const key = `id:${toolCallId}`;
      if (this.activeCalls.has(key)) {
        this.activeCalls.delete(key);
        removed = true;
      }
    }
    if (!removed) {
      for (const [key, activeName] of this.activeCalls) {
        if (!name || activeName === name) {
          this.activeCalls.delete(key);
          removed = true;
          break;
        }
      }
    }
    this.syncActiveTools();
  }

  private syncActiveTools(): void {
    this.status.activeTools = [...this.activeCalls.values()].filter((name) => name.length > 0);
  }

  private appendContextEntry(entry: DialogueContextEntry): void {
    if (this.context.some((existing) => existing.turnId === entry.turnId)) return;
    this.context.push(entry);
    if (this.context.length > MAX_CONTEXT_ENTRIES) {
      this.context.splice(0, this.context.length - MAX_CONTEXT_ENTRIES);
    }
  }

  private async completeWithTimeout(
    llm: DialogueLlm,
    request: DialogueLlmRequest,
  ): Promise<string | null> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(null), STATUS_LLM_TIMEOUT_MS);
        timeoutHandle.unref?.();
      });
      const call = Promise.resolve()
        .then(() => llm.complete(request))
        .catch((err) => {
          this.logger?.debug?.('dialogue session status llm failed', err);
          return null;
        });
      const result = await Promise.race([call, timeout]);
      return typeof result === 'string' ? result : null;
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  }

  private isAcceptableStatusAnswer(
    answer: string,
    status: DialogueStatus,
    groundingText: string,
  ): boolean {
    if (!answer) return false;
    if (matchesPrediction(answer)) return false;
    if (MARKDOWN_OR_URL_RE.test(answer)) return false;
    const toolNames = [
      ...(Array.isArray(status.activeTools) ? status.activeTools : []),
      ...(status.lastFinishedTool ? [status.lastFinishedTool] : []),
    ];
    if (mentionsRawToolName(answer, toolNames)) return false;
    if (!isStatusAnswerGrounded(answer, groundingText)) return false;
    return true;
  }
}
