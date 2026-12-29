/**
 * Semantic narration for the foreground dialogue layer.
 *
 * Event-driven only: reacts to tool lifecycle events, coalesces while a fast
 * LLM call is in flight, enforces a minimum spacing and a per-turn cap, and
 * dedupes normalized sentences per turn and across the call. The LLM output is
 * primary; a localized deterministic template catalog is the fallback. Every
 * candidate must pass prediction, output-shape and grounding guards before it
 * can reach `onNarration`.
 */

import { classifyToolFiller, resolveFillerLanguage, type FillerKey } from '../filler.js';
import { adaptVoiceLogger } from '../logging.js';
import { dialogueStyleGuidance } from './style.js';
import type { DialogueStyle } from '../config.js';
import type { VoiceLogger } from '../types.js';
import { extractTaskFacts } from './facts.js';
import type {
  DialogueContextEntry,
  DialogueLlm,
  DialogueLlmRequest,
  NarrationMeta,
  SemanticEvent,
} from './types.js';

const NARRATION_LLM_TIMEOUT_MS = 2500;
const SUMMARY_MAX_CHARS = 240;

type NarrationKind = 'started' | 'finished' | 'finished_error' | 'progress';
type NarrationLanguage = 'zh-CN' | 'en';
type ToolCategory =
  | 'tool_search'
  | 'tool_shell'
  | 'tool_screen'
  | 'tool_file'
  | 'tool_memory'
  | 'tool_media'
  | 'tool_generic';

const TOOL_CATEGORIES: readonly ToolCategory[] = [
  'tool_search',
  'tool_shell',
  'tool_screen',
  'tool_file',
  'tool_memory',
  'tool_media',
  'tool_generic',
];

const CATEGORY_LABELS: Record<ToolCategory, string> = {
  tool_search: 'search',
  tool_shell: 'command execution',
  tool_screen: 'screen interaction',
  tool_file: 'file access',
  tool_memory: 'notes and records',
  tool_media: 'image or media',
  tool_generic: 'general work',
};

export interface TaskNarratorOptions {
  llm: DialogueLlm | null;
  language: string;
  /** Foreground speaking-style preset (`voice.dialogue.style`). */
  style?: DialogueStyle;
  enabled: boolean;
  minIntervalMs: number;
  maxPerTurn: number;
  requireGrounding: boolean;
  allowPrediction: boolean;
  onNarration: (text: string, meta: NarrationMeta) => void;
  getContext?: () => { userText?: string; recent?: DialogueContextEntry[] };
  logger?: VoiceLogger;
}

interface NarrationEvent {
  kind: NarrationKind;
  category: ToolCategory;
  toolName: string;
  reason: string;
  summary: string;
}

const NARRATION_SYSTEM_PROMPT = [
  'You are the spoken progress narrator of a voice assistant.',
  'A task is running and you say one short line out loud so the user knows what is happening.',
  'Rules:',
  '- Reply in the language named in the user message (for example zh-CN or en).',
  '- Exactly one short conversational sentence, the way a person would say it out loud.',
  '- Only restate facts that appear in the event summary. Never invent numbers, paths, names, progress or results.',
  '- Never mention tool names, tool arguments, raw logs, code, file listings or Markdown.',
  '- Never predict or estimate remaining time. Never say "almost", "soon", "just a moment", "very soon" or similar.',
  '- Do not repeat a sentence that was already spoken.',
  '- Output plain text only: no quotes, no JSON, no list markers.',
].join('\n');

const PREDICTION_ZH_RE =
  /马上|快好了|快了|很快|立刻|稍等|稍候|稍后|片刻|一会儿|就快|即将|这就好|还需要[一二几]?点?时间|再等|等一下|等我一下/u;
const PREDICTION_EN_RE =
  /\b(almost|soon|shortly|momentarily|any second|any moment|just a (?:second|moment)|one (?:second|moment)|in a moment|right away|hang on|hold on|give me a (?:second|moment)|a few (?:seconds|moments)|wait a (?:second|moment)|nearly (?:done|finished|there))\b/i;

const MARKDOWN_OR_URL_RE =
  /\*\*|__|`|^\s*#{1,6}\s|^\s*[-*+]\s|^\s*\d+[.)]\s|\[[^\]]*\]\([^)]*\)|https?:\/\/|www\./i;

type NarrationTemplateCatalog = Record<
  NarrationLanguage,
  Record<NarrationKind, Record<ToolCategory, readonly string[]>>
>;

/**
 * Localized fallback templates keyed by event kind and tool category. Never
 * predictive, never containing numbers, tool names or raw logs; selection is
 * dedupe-aware and rotates a cursor so repeated events vary.
 */
const NARRATION_TEMPLATES: NarrationTemplateCatalog = {
  'zh-CN': {
    started: {
      tool_search: ['我先查一下相关资料', '我先搜一下这个内容', '我先去查一下'],
      tool_shell: ['我先跑一下这个命令', '我先执行一下', '我先运行一下看看'],
      tool_screen: ['我先看一下屏幕', '我先看一眼当前界面', '我先操作一下界面'],
      tool_file: ['我先看一下相关文件', '我先翻一下这些文件', '我先读一下文件内容'],
      tool_memory: ['我先翻一下之前的记录', '我先查一下记忆里的内容', '我先回忆一下相关信息'],
      tool_media: ['我先看一下这个图片', '我先识别一下这个素材', '我先看一眼画面内容'],
      tool_generic: ['我先处理一下这个环节', '我先看一下这个步骤', '我先着手处理'],
    },
    finished: {
      tool_search: ['资料查到了', '搜索这一步完成了', '相关资料已经查到'],
      tool_shell: ['命令跑完了', '这一步已经执行完成', '命令这边跑完了'],
      tool_screen: ['界面这边看完了', '屏幕上的情况看完了', '界面操作完成了'],
      tool_file: ['文件看完了', '这些文件读完了', '文档内容看完了'],
      tool_memory: ['记录翻完了', '之前的记录查完了', '记忆里的内容看完了'],
      tool_media: ['图片看完了', '素材识别完了', '画面内容看完了'],
      tool_generic: ['这一步做完了', '这个步骤完成了', '这一步处理完了'],
    },
    finished_error: {
      tool_search: [
        '刚才搜索没成功，我换个方式查',
        '搜索这边出错了，我换条路试一下',
        '资料没查到，我换个方法再找',
      ],
      tool_shell: [
        '刚才的命令没跑成功，我换个办法',
        '命令这边报错了，我调整一下',
        '执行没成功，我换个方式试试',
      ],
      tool_screen: [
        '界面上刚才没点成功，我换个方式',
        '界面这一步没成功，我调整一下',
        '屏幕操作出错了，我换个办法',
      ],
      tool_file: [
        '文件这边没读成功，我换个方式',
        '刚才文件出错，我换个办法看',
        '文件没读出来，我换条路试试',
      ],
      tool_memory: [
        '刚才记录没查到，我换个方式',
        '记录这边出错了，我再找找',
        '之前的内容没翻到，我换个地方找',
      ],
      tool_media: [
        '图片这边没识别成功，我换个方式',
        '素材处理出错了，我换个办法',
        '刚才画面没处理成功，我调整一下',
      ],
      tool_generic: [
        '刚才那一步没成功，我换个方式',
        '这一步出错了，我调整一下再试',
        '刚才没做成，我换个办法',
      ],
    },
    progress: {
      tool_search: ['搜索还在进行，我接着看结果', '资料还在查，我在看内容', '还在查资料，我继续翻'],
      tool_shell: ['命令还在跑，我在看输出', '还在执行，我盯着输出', '命令还在进行，我接着看结果'],
      tool_screen: ['界面还在处理，我接着看', '屏幕这边还在看', '还在操作界面，我接着看画面'],
      tool_file: ['文件还在看，我接着读', '还在读文件，内容我接着看', '文件内容还在过目'],
      tool_memory: ['还在翻之前的记录', '记录还在查，我接着看', '还在看记忆里的内容'],
      tool_media: ['画面还在处理，我接着看', '还在识别这个素材', '图片还在看，我继续处理'],
      tool_generic: [
        '还在处理，我接着看',
        '这边还在进行，我继续跟进',
        '还在处理这个环节，我接着看',
      ],
    },
  },
  en: {
    started: {
      tool_search: [
        'Let me look that up',
        'Let me check the relevant information',
        "I'm searching for that",
      ],
      tool_shell: ['Let me run this command', "I'm running that now", 'Let me execute this step'],
      tool_screen: [
        'Let me check the screen',
        "I'm looking at the current screen",
        'Let me go through the interface',
      ],
      tool_file: [
        'Let me read the relevant files',
        "I'm going through the files now",
        'Let me look at the file contents',
      ],
      tool_memory: [
        'Let me check the earlier notes',
        "I'm looking back at the records",
        'Let me recall what we had',
      ],
      tool_media: [
        'Let me look at the image',
        "I'm checking the picture now",
        'Let me inspect the media',
      ],
      tool_generic: [
        'Let me take care of this step',
        "I'm handling this part now",
        'Let me work on this',
      ],
    },
    finished: {
      tool_search: ['The search is done', 'I got the information I needed', 'That lookup finished'],
      tool_shell: [
        'The command finished running',
        'That step ran to completion',
        'The command completed',
      ],
      tool_screen: [
        'I finished checking the screen',
        'The screen part is done',
        "I've looked over the interface",
      ],
      tool_file: [
        'I finished reading the files',
        'The files are read',
        'I went through the file contents',
      ],
      tool_memory: [
        'I finished checking the earlier notes',
        'The records are checked',
        'I looked back at the memory entries',
      ],
      tool_media: [
        'I finished looking at the image',
        'The media is checked',
        'I looked over the picture',
      ],
      tool_generic: ['That step is done', 'I finished that part', 'That step completed'],
    },
    finished_error: {
      tool_search: [
        "That search didn't work, let me try another way",
        "The lookup failed, I'll take a different route",
        'Search hit an error, let me try another approach',
      ],
      tool_shell: [
        "That command didn't succeed, let me adjust",
        "The command errored, I'll try a different approach",
        'Running it failed, let me switch tactics',
      ],
      tool_screen: [
        "That screen action didn't work, let me adjust",
        "The interface step failed, I'll try another way",
        "I couldn't complete that screen step, let me adjust",
      ],
      tool_file: [
        "Reading the file didn't work, let me try another way",
        "The file step failed, I'll take a different route",
        "That file didn't come through, let me adjust",
      ],
      tool_memory: [
        "Checking the notes didn't work, let me look elsewhere",
        "That record lookup failed, I'll try another route",
        "I couldn't pull up the notes, let me look again",
      ],
      tool_media: [
        "Inspecting the media didn't work, let me adjust",
        "That image step failed, I'll try another approach",
        'Looking at the media failed, let me switch tactics',
      ],
      tool_generic: [
        "That step didn't work, let me try another way",
        'That part hit an error, let me adjust',
        "That didn't succeed, let me take a different route",
      ],
    },
    progress: {
      tool_search: [
        "Still searching, I'm going through the results",
        "The search is still running, I'm reading through it",
        "I'm still looking through the search results",
      ],
      tool_shell: [
        "The command is still running, I'm watching the output",
        "Still executing, I'm checking the output",
        "The command is still going, I'm reading its output",
      ],
      tool_screen: [
        'Still checking the screen',
        "I'm still going through the interface",
        'Still working on the screen',
      ],
      tool_file: [
        'Still reading through the files',
        "I'm going through the file contents",
        'Still working through the documents',
      ],
      tool_memory: [
        'Still going through the earlier notes',
        "I'm still checking the records",
        'Still looking back at the notes',
      ],
      tool_media: [
        'Still inspecting the media',
        "I'm still going through the picture",
        'Still working through the media',
      ],
      tool_generic: [
        'Still working through this part',
        'Still in progress on this step',
        "I'm still going through this",
      ],
    },
  },
};

function normalizeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function sanitizeOneLine(text: unknown, maxChars = SUMMARY_MAX_CHARS): string {
  const single = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 1))}…`;
}

function categoryOf(toolName?: string): ToolCategory {
  const key: FillerKey = classifyToolFiller(toolName);
  return (TOOL_CATEGORIES as readonly string[]).includes(key)
    ? (key as ToolCategory)
    : 'tool_generic';
}

function describeEvent(evt: SemanticEvent): NarrationEvent | null {
  switch (evt.type) {
    case 'tool.started': {
      const category = categoryOf(evt.toolName);
      const parts = [`A tool step started (category: ${CATEGORY_LABELS[category]}).`];
      const args = sanitizeOneLine(evt.argsSummary);
      if (args) parts.push(`Args summary: ${args}`);
      return {
        kind: 'started',
        category,
        toolName: typeof evt.toolName === 'string' ? evt.toolName : '',
        reason: `started:${category}`,
        summary: parts.join(' '),
      };
    }
    case 'tool.progress': {
      const category = categoryOf(evt.toolName);
      const parts = [`A tool step reported progress (category: ${CATEGORY_LABELS[category]}).`];
      const summary = sanitizeOneLine(evt.summary);
      if (summary) parts.push(`Progress summary: ${summary}`);
      return {
        kind: 'progress',
        category,
        toolName: typeof evt.toolName === 'string' ? evt.toolName : '',
        reason: `progress:${category}`,
        summary: parts.join(' '),
      };
    }
    case 'tool.finished': {
      const category = categoryOf(evt.toolName);
      const kind: NarrationKind = evt.isError ? 'finished_error' : 'finished';
      const parts = [
        `A tool step ${evt.isError ? 'failed' : 'finished'} (category: ${CATEGORY_LABELS[category]}).`,
      ];
      if (typeof evt.durationMs === 'number' && Number.isFinite(evt.durationMs)) {
        parts.push(`Duration: ${Math.round(evt.durationMs)} ms.`);
      }
      const result = sanitizeOneLine(evt.resultSummary);
      if (result) parts.push(`${evt.isError ? 'Error' : 'Result'} summary: ${result}`);
      return {
        kind,
        category,
        toolName: typeof evt.toolName === 'string' ? evt.toolName : '',
        reason: `${kind}:${category}`,
        summary: parts.join(' '),
      };
    }
    default:
      return null;
  }
}

function normalizeForDedupe(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function stripSurroundingQuotes(text: string): string {
  let out = text;
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
    ['「', '」'],
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of pairs) {
      if (out.length >= open.length + close.length && out.startsWith(open) && out.endsWith(close)) {
        out = out.slice(open.length, out.length - close.length).trim();
        changed = true;
      }
    }
  }
  return out;
}

function normalizeSpoken(raw: string): string {
  const single = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripSurroundingQuotes(single).trim();
}

function matchesPrediction(text: string): boolean {
  return PREDICTION_ZH_RE.test(text) || PREDICTION_EN_RE.test(text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function violatesOutputShape(text: string, event: NarrationEvent): boolean {
  if (MARKDOWN_OR_URL_RE.test(text)) return true;
  const toolName = event.toolName.trim();
  if (toolName.length >= 3) {
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(toolName)}($|[^A-Za-z0-9_])`, 'i');
    if (re.test(text)) return true;
  }
  return false;
}

/**
 * Grounding guard: every numeric token (and any path-like token) in the
 * narration must already exist in the grounded event summary.
 */
function isGroundedInEvent(text: string, summary: string): boolean {
  const spokenFacts = extractTaskFacts(text);
  if (spokenFacts.numbers.length === 0 && spokenFacts.files.length === 0) return true;
  const summaryFacts = extractTaskFacts(summary);
  for (const number of spokenFacts.numbers) {
    if (!summaryFacts.numbers.includes(number)) return false;
  }
  for (const file of spokenFacts.files) {
    if (!summaryFacts.files.includes(file) && !summary.includes(file)) return false;
  }
  return true;
}

function templateKey(kind: NarrationKind, category: ToolCategory): string {
  return `${kind}:${category}`;
}

/**
 * Stateful progress narrator owned by the dialogue session for one voice call.
 */
export class TaskNarrator {
  private readonly llm: DialogueLlm | null;
  private readonly language: string;
  private readonly style: string;
  private readonly lang: NarrationLanguage;
  private readonly enabled: boolean;
  private readonly minIntervalMs: number;
  private readonly maxPerTurn: number;
  private readonly requireGrounding: boolean;
  private readonly allowPrediction: boolean;
  private readonly onNarration: (text: string, meta: NarrationMeta) => void;
  private readonly getContext?: () => { userText?: string; recent?: DialogueContextEntry[] };
  private readonly logger?: VoiceLogger;

  private turnActive = false;
  private disposed = false;
  private currentTurnId = '';
  private userText = '';
  private generation = 0;
  private inFlight = false;
  private pending?: NarrationEvent;
  private timer?: ReturnType<typeof setTimeout>;
  private lastEmitAt?: number;
  private narrationCount = 0;
  private turnUsed = new Set<string>();
  private readonly callUsed = new Set<string>();
  private readonly templateCursor = new Map<string, number>();

  constructor(options: TaskNarratorOptions) {
    this.llm = options.llm;
    this.language = (typeof options.language === 'string' && options.language.trim()) || 'zh-CN';
    this.style = dialogueStyleGuidance(options.style);
    this.lang = resolveFillerLanguage(this.language);
    this.enabled = Boolean(options.enabled);
    this.minIntervalMs = normalizeNonNegative(options.minIntervalMs);
    this.maxPerTurn = normalizeNonNegative(options.maxPerTurn);
    this.requireGrounding = Boolean(options.requireGrounding);
    this.allowPrediction = Boolean(options.allowPrediction);
    this.onNarration = options.onNarration;
    this.getContext = options.getContext;
    this.logger = adaptVoiceLogger(options.logger);
  }

  get count(): number {
    return this.narrationCount;
  }

  /**
   * Start a new task turn: reset counters, turn-level dedupe and throttle.
   * The call-level dedupe set and template cursors persist across turns.
   */
  resetTurn(turnId: string, userText: string): void {
    if (this.disposed) return;
    this.generation++;
    this.clearTimer();
    this.pending = undefined;
    this.inFlight = false;
    this.turnActive = true;
    this.currentTurnId = typeof turnId === 'string' ? turnId : '';
    this.userText = typeof userText === 'string' ? userText : '';
    this.turnUsed = new Set<string>();
    this.narrationCount = 0;
    this.lastEmitAt = undefined;
  }

  handleEvent(evt: SemanticEvent): void {
    if (!this.enabled || this.disposed || !this.turnActive) return;
    if (!evt || typeof evt !== 'object') return;
    if (
      evt.type !== 'tool.started' &&
      evt.type !== 'tool.progress' &&
      evt.type !== 'tool.finished'
    ) {
      return;
    }
    if (this.currentTurnId && evt.turnId !== this.currentTurnId) return;
    if (this.narrationCount >= this.maxPerTurn) return;
    const desc = describeEvent(evt);
    if (!desc) return;
    if (this.inFlight) {
      // Coalesce while the fast LLM is running: keep only the latest event.
      this.pending = desc;
      return;
    }
    this.scheduleOrRun(desc);
  }

  /**
   * Cancel pending work and stop accepting events for this turn. Emitted
   * dedupe sets and the turn count stay until the next `resetTurn`.
   */
  endTurn(): void {
    this.generation++;
    this.clearTimer();
    this.pending = undefined;
    this.inFlight = false;
    this.turnActive = false;
  }

  dispose(): void {
    this.disposed = true;
    this.endTurn();
  }

  private isCurrent(gen: number): boolean {
    return gen === this.generation && !this.disposed && this.turnActive;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private isDuplicate(normalized: string): boolean {
    return this.turnUsed.has(normalized) || this.callUsed.has(normalized);
  }

  private scheduleOrRun(desc: NarrationEvent): void {
    if (!this.enabled || this.disposed || !this.turnActive) return;
    if (this.narrationCount >= this.maxPerTurn) return;
    const now = Date.now();
    const elapsed =
      this.lastEmitAt === undefined ? Number.POSITIVE_INFINITY : now - this.lastEmitAt;
    if (this.minIntervalMs <= 0 || elapsed >= this.minIntervalMs) {
      this.startNarration(desc);
      return;
    }
    this.pending = desc;
    this.scheduleTimer(this.minIntervalMs - elapsed);
  }

  private scheduleTimer(delayMs: number): void {
    if (this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        const pending = this.pending;
        this.pending = undefined;
        if (!pending || !this.turnActive || this.disposed) return;
        if (this.inFlight) {
          this.pending = pending;
          return;
        }
        if (this.enabled && this.narrationCount < this.maxPerTurn) {
          this.startNarration(pending);
        }
      },
      Math.max(0, Math.trunc(delayMs)),
    );
    this.timer.unref?.();
  }

  private startNarration(desc: NarrationEvent): void {
    if (!this.enabled || this.disposed || !this.turnActive) return;
    if (this.narrationCount >= this.maxPerTurn) return;
    if (!this.llm) {
      this.emitTemplate(desc);
      return;
    }
    this.inFlight = true;
    const gen = this.generation;
    void this.generateNarration(desc, gen);
  }

  private async generateNarration(desc: NarrationEvent, gen: number): Promise<void> {
    try {
      const raw = await this.callLlm(desc);
      if (this.isCurrent(gen)) {
        const accepted = this.acceptLlm(raw, desc);
        if (accepted) {
          this.emitNarration(accepted.text, desc, 'llm', accepted.grounded);
        } else {
          this.emitTemplate(desc);
        }
      }
    } catch (err) {
      this.logger?.warn?.('dialogue narrator generation failed', err);
      if (this.isCurrent(gen)) this.emitTemplate(desc);
    } finally {
      if (this.isCurrent(gen)) {
        this.inFlight = false;
        const next = this.pending;
        this.pending = undefined;
        if (next) this.scheduleOrRun(next);
      }
    }
  }

  private async callLlm(desc: NarrationEvent): Promise<string | null> {
    const llm = this.llm;
    if (!llm) return null;
    const request: DialogueLlmRequest = {
      system: `${NARRATION_SYSTEM_PROMPT}\n${this.style}`,
      prompt: this.buildPrompt(desc),
      maxTokens: 96,
      temperature: 0.7,
      timeoutMs: NARRATION_LLM_TIMEOUT_MS,
    };
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(null), NARRATION_LLM_TIMEOUT_MS);
        timeoutHandle.unref?.();
      });
      const result = await Promise.race([llm.complete(request), timeout]);
      return typeof result === 'string' ? result : null;
    } catch (err) {
      this.logger?.debug?.('dialogue narrator llm failed', err);
      return null;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  private buildPrompt(desc: NarrationEvent): string {
    const ctx = this.safeContext();
    const lines: string[] = [`Language: ${this.language}`];
    const userText = sanitizeOneLine(ctx?.userText || this.userText, SUMMARY_MAX_CHARS).trim();
    if (userText) lines.push(`User request: ${userText}`);
    lines.push(`Event summary: ${desc.summary}`);
    const recent = Array.isArray(ctx?.recent) ? ctx.recent.slice(-3) : [];
    if (recent.length > 0) {
      const contextLines: string[] = [];
      for (const entry of recent) {
        if (!entry || typeof entry !== 'object') continue;
        const requestText = sanitizeOneLine(entry.userText, 140);
        const outcome = sanitizeOneLine(entry.spoken || entry.followUp || '', 160);
        if (!requestText && !outcome) continue;
        contextLines.push(
          `- Earlier task: ${requestText}${outcome ? ` -> ${outcome}` : ` (${entry.status})`}`,
        );
      }
      if (contextLines.length > 0) {
        lines.push('Recent context:');
        lines.push(...contextLines);
      }
    }
    lines.push('Say one short spoken progress sentence now.');
    return lines.join('\n');
  }

  private safeContext(): { userText?: string; recent?: DialogueContextEntry[] } | undefined {
    if (!this.getContext) return undefined;
    try {
      return this.getContext();
    } catch (err) {
      this.logger?.debug?.('dialogue narrator getContext failed', err);
      return undefined;
    }
  }

  private acceptLlm(
    raw: string | null,
    desc: NarrationEvent,
  ): { text: string; grounded: boolean } | null {
    if (typeof raw !== 'string') return null;
    const text = normalizeSpoken(raw);
    if (!text || !normalizeForDedupe(text)) return null;
    if (!this.allowPrediction && matchesPrediction(text)) {
      this.logger?.debug?.('dialogue narrator rejected prediction', { reason: desc.reason });
      return null;
    }
    if (violatesOutputShape(text, desc)) {
      this.logger?.debug?.('dialogue narrator rejected output shape', { reason: desc.reason });
      return null;
    }
    const grounded = isGroundedInEvent(text, desc.summary);
    if (this.requireGrounding && !grounded) {
      this.logger?.debug?.('dialogue narrator rejected ungrounded text', { reason: desc.reason });
      return null;
    }
    if (this.isDuplicate(normalizeForDedupe(text))) {
      this.logger?.debug?.('dialogue narrator rejected duplicate text', { reason: desc.reason });
      return null;
    }
    return { text, grounded };
  }

  private pickTemplate(desc: NarrationEvent): string | undefined {
    const catalog = NARRATION_TEMPLATES[this.lang] ?? NARRATION_TEMPLATES['zh-CN'];
    const list = catalog[desc.kind]?.[desc.category] ?? catalog[desc.kind]?.['tool_generic'] ?? [];
    if (list.length === 0) return undefined;
    const key = templateKey(desc.kind, desc.category);
    const start = this.templateCursor.get(key) ?? 0;
    for (let offset = 0; offset < list.length; offset++) {
      const index = (start + offset) % list.length;
      const phrase = list[index]!;
      const normalized = normalizeForDedupe(phrase);
      if (!normalized || this.isDuplicate(normalized)) continue;
      if (!this.allowPrediction && matchesPrediction(phrase)) continue;
      if (violatesOutputShape(phrase, desc)) continue;
      if (this.requireGrounding && !isGroundedInEvent(phrase, desc.summary)) continue;
      this.templateCursor.set(key, (index + 1) % list.length);
      return phrase;
    }
    return undefined;
  }

  private emitTemplate(desc: NarrationEvent): void {
    if (!this.enabled || this.disposed || !this.turnActive) return;
    if (this.narrationCount >= this.maxPerTurn) return;
    const phrase = this.pickTemplate(desc);
    if (!phrase) return;
    this.emitNarration(phrase, desc, 'template', true);
  }

  private emitNarration(
    text: string,
    desc: NarrationEvent,
    source: 'llm' | 'template',
    grounded: boolean,
  ): void {
    if (!this.enabled || this.disposed || !this.turnActive) return;
    if (this.narrationCount >= this.maxPerTurn) return;
    const normalized = normalizeForDedupe(text);
    if (!normalized || this.isDuplicate(normalized)) return;
    this.turnUsed.add(normalized);
    this.callUsed.add(normalized);
    this.narrationCount++;
    this.lastEmitAt = Date.now();
    try {
      this.onNarration(text, { reason: desc.reason, source, grounded });
    } catch (err) {
      this.logger?.warn?.('dialogue narrator sink failed', err);
    }
  }
}
