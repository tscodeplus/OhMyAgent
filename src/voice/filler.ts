/**
 * Filler phrases (zh-CN / en) and the turn-scoped filler scheduler.
 *
 * Shared phrases are selected by phase/tool category, rotated across turns
 * (and across calls via a seed), deduped within a turn and capped by
 * `maxPerTurn`. Nothing here hardcodes a provider or model.
 */

import type { VoiceLogger } from './types.js';
import { adaptVoiceLogger } from './logging.js';

export type FillerLanguage = 'zh-CN' | 'en';

export const FILLER_KEYS = [
  'thinking',
  'tool_search',
  'tool_shell',
  'tool_screen',
  'tool_file',
  'tool_memory',
  'tool_media',
  'tool_generic',
  'progress',
  'retry',
] as const;

export type FillerKey = (typeof FILLER_KEYS)[number];

export type FillerReason = 'thinking' | 'tool' | 'progress' | 'retry';
export type FillerKind = FillerReason;

export interface FillerKindSwitches {
  thinking?: boolean;
  tool?: boolean;
  progress?: boolean;
  retry?: boolean;
}

/** Map a concrete phrase key to its configurable class. */
export function fillerKindOf(key: FillerKey): FillerKind {
  switch (key) {
    case 'thinking':
      return 'thinking';
    case 'progress':
      return 'progress';
    case 'retry':
      return 'retry';
    default:
      return 'tool';
  }
}

export const FILLER_CATALOG: Record<FillerLanguage, Record<FillerKey, readonly string[]>> = {
  'zh-CN': {
    thinking: ['收到', '收到，我看一下', '收到，请稍等', '收到，我来处理', '收到，我想一下'],
    tool_search: [
      '我搜索一下',
      '我调工具查一下',
      '我找一下',
      '我帮你查查',
      '我去搜搜看',
      '稍等，我查一下资料',
    ],
    tool_shell: [
      '我调工具处理一下',
      '我运行一下',
      '我跑一下看看',
      '稍等，我试一下',
      '我执行一下',
      '我来处理一下',
    ],
    tool_screen: [
      '我看一下屏幕',
      '我看一下界面',
      '我看一下当前屏幕',
      '我瞄一眼画面',
      '我操作一下界面',
    ],
    tool_file: [
      '我翻一下文件',
      '我读一下内容',
      '我查一下文档',
      '我整理一下资料',
      '稍等，我看下文件',
    ],
    tool_memory: [
      '我翻一下记录',
      '我回忆一下',
      '我查一下之前的记录',
      '我找一下备忘',
      '我想想之前说过的',
    ],
    tool_media: [
      '我看一下图片',
      '我识别一下内容',
      '我看一眼这张图',
      '我处理一下这个素材',
      '稍等，我看下画面',
    ],
    tool_generic: ['我处理一下', '我看看', '我操作一下', '我来处理', '稍等，我弄一下'],
    progress: [
      '还在处理，稍等',
      '还在进行中，请稍等',
      '可能还要一会儿，好了我告诉你',
      '还需要一点时间，请稍等',
      '我还在处理，稍等一下',
    ],
    retry: [
      '稍等，我换个方式试试',
      '刚才没成功，我再试一次',
      '稍等，我重新试一下',
      '我换条路再试一下',
    ],
  },
  en: {
    thinking: [
      'Hmm, let me think.',
      'Let me take a look.',
      'One moment.',
      'Just a second.',
      'Let me think about that.',
    ],
    tool_search: [
      'Let me search for that.',
      'Let me look that up.',
      'Let me check that for you.',
      'Searching for it now.',
    ],
    tool_shell: [
      'Let me run that.',
      'Let me execute that.',
      'Running that now.',
      'Let me try that.',
    ],
    tool_screen: [
      'Let me check the screen.',
      'Let me look at the screen.',
      'Checking the screen now.',
      'Let me take a quick look.',
    ],
    tool_file: [
      'Let me check the file.',
      'Let me take a look at the document.',
      'Let me read that.',
      'Going through the file now.',
    ],
    tool_memory: [
      'Let me check my notes.',
      'Let me recall that.',
      'Looking back at our notes.',
      'Let me check what we had before.',
    ],
    tool_media: [
      'Let me look at the image.',
      'Let me check the picture.',
      'Looking at the media now.',
      'Let me take a look at that.',
    ],
    tool_generic: [
      'Let me take care of that.',
      'Let me look into it.',
      'Let me handle this.',
      'I will take a look.',
    ],
    progress: [
      'Still working on it, one moment.',
      'Still in progress, please hold on.',
      'Still working on it, thanks for waiting.',
      'Just a little longer, please hold on.',
    ],
    retry: [
      'One moment, let me try another way.',
      'That did not work, let me try again.',
      'Let me try a different way.',
    ],
  },
};

export function resolveFillerLanguage(language?: string): FillerLanguage {
  return language?.toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
}

/** Map a tool name to a natural filler category (never speaks the tool name). */
export function classifyToolFiller(toolName?: string): FillerKey {
  const name = (toolName ?? '').toLowerCase();
  if (!name) return 'tool_generic';
  if (/memory|note|remember|recall|history|log|schedule|cron|remind|calendar|todo/.test(name)) {
    return 'tool_memory';
  }
  if (/image|vision|photo|ocr|video|audio|media|tts|speech|draw|paint/.test(name)) {
    return 'tool_media';
  }
  if (
    /file|read|write|edit|glob|ls|dir|folder|document|doc|pdf|excel|sheet|csv|attach|upload|download/.test(
      name,
    )
  ) {
    return 'tool_file';
  }
  if (/search|web|query|grep|find|lookup|fetch|browse|research/.test(name)) return 'tool_search';
  if (/bash|shell|exec|terminal|command|cmd|run|code|script/.test(name)) return 'tool_shell';
  if (/computer|screen|desktop|ui|click|window|browser|page|mouse|keyboard/.test(name)) {
    return 'tool_screen';
  }
  return 'tool_generic';
}

export interface FillerSelection {
  text: string;
  /** Cursor to use for the next selection of this key. */
  nextCursor: number;
}

/**
 * Pick the next unused phrase for `key`, starting at `cursor` and rotating
 * modulo the catalog length. Returns the next cursor so callers can vary the
 * phrase across turns/calls instead of always replaying the first entry.
 */
export function selectFillerWithCursor(
  language: FillerLanguage | string,
  key: FillerKey,
  used?: ReadonlySet<string>,
  cursor = 0,
): FillerSelection | undefined {
  const lang = resolveFillerLanguage(language);
  const catalog = FILLER_CATALOG[lang] ?? FILLER_CATALOG['zh-CN'];
  const phrases = catalog[key] ?? catalog.tool_generic;
  if (phrases.length === 0) return undefined;
  const start = ((Math.trunc(cursor) % phrases.length) + phrases.length) % phrases.length;
  for (let offset = 0; offset < phrases.length; offset++) {
    const index = (start + offset) % phrases.length;
    const phrase = phrases[index];
    if (used?.has(phrase)) continue;
    return { text: phrase, nextCursor: (index + 1) % phrases.length };
  }
  return undefined;
}

/** First phrase for `key` not yet used this turn (cursor defaults to 0). */
export function selectFiller(
  language: FillerLanguage | string,
  key: FillerKey,
  used?: ReadonlySet<string>,
  cursor = 0,
): string | undefined {
  return selectFillerWithCursor(language, key, used, cursor)?.text;
}

export type RetryFillerReason = 'timeout' | 'rate_limit' | 'transient';

/**
 * First rate-limit backoffs at or below this are treated as a fast upstream
 * blip and stay silent; longer waits are real dead-air that get announced.
 */
const FAST_FIRST_RETRY_SILENCE_MS = 3000;

export interface RetryFillerInfo {
  scope?: 'retry' | 'fallback';
  attempt?: number;
  delayMs?: number;
  reason?: RetryFillerReason;
}

export interface FillerSchedulerOptions {
  enabled: boolean;
  firstDelayMs: number;
  /** Grace period before announcing a slow retry (quick retries stay silent). */
  retryDelayMs?: number;
  progressIntervalMs: number;
  maxPerTurn: number;
  /** Per-type switches; omitted types default to enabled. */
  kinds?: FillerKindSwitches;
  language?: string;
  /** Starting phrase index per key; lets separate calls vary first filler. */
  rotationSeed?: number;
  onFiller: (text: string, key: FillerKey, reason: FillerReason) => void;
  logger?: VoiceLogger;
}

/**
 * Stateful timing/dedupe/cap for filler playback during one Agent turn.
 * The output policy owns it and disposes it with the call session.
 */
export class FillerScheduler {
  private readonly language: FillerLanguage;
  private readonly enabled: boolean;
  private readonly firstDelayMs: number;
  private readonly retryDelayMs: number;
  private readonly progressIntervalMs: number;
  private readonly maxPerTurn: number;
  private readonly kinds: Required<FillerKindSwitches>;
  private readonly rotationSeed: number;
  private readonly onFiller: (text: string, key: FillerKey, reason: FillerReason) => void;
  private readonly logger?: VoiceLogger;

  private firstTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private progressTimer?: ReturnType<typeof setInterval>;
  private used = new Set<string>();
  private phraseCursor = new Map<FillerKey, number>();
  private turnStartCursor = new Map<FillerKey, number>();
  private count = 0;
  private firstDelivered = false;
  private firstEmittedThisTurn = false;
  private retrySpoken = false;
  private answerStarted = false;
  private paused = false;
  private activeTools = 0;
  private turnActive = false;

  private pendingFirstKey: FillerKey = 'thinking';
  private pendingFirstReason: FillerReason = 'thinking';

  constructor(options: FillerSchedulerOptions) {
    this.language = resolveFillerLanguage(options.language);
    this.enabled = options.enabled;
    this.firstDelayMs = options.firstDelayMs;
    this.retryDelayMs = options.retryDelayMs ?? 1500;
    this.progressIntervalMs = options.progressIntervalMs;
    this.maxPerTurn = options.maxPerTurn;
    this.rotationSeed = (() => {
      const seed = options.rotationSeed;
      return typeof seed === 'number' && Number.isFinite(seed) ? Math.trunc(seed) : 0;
    })();
    this.kinds = {
      thinking: options.kinds?.thinking ?? true,
      tool: options.kinds?.tool ?? true,
      progress: options.kinds?.progress ?? true,
      retry: options.kinds?.retry ?? true,
    };
    this.onFiller = options.onFiller;
    this.logger = adaptVoiceLogger(options.logger);
  }

  get emittedCount(): number {
    return this.count;
  }

  startTurn(): void {
    this.clearTimers();
    this.used = new Set();
    this.turnStartCursor = new Map(this.phraseCursor);
    this.count = 0;
    this.firstDelivered = false;
    this.firstEmittedThisTurn = false;
    this.retrySpoken = false;
    this.answerStarted = false;
    this.activeTools = 0;
    this.turnActive = true;
    this.pendingFirstKey = 'thinking';
    this.pendingFirstReason = 'thinking';
    this.requestFirst('thinking', 'thinking');
  }

  onPhase(phase: string | undefined, toolName?: string): void {
    if (!this.turnActive) return;
    if (phase === 'tool') {
      // Once answer text has started, no filler or progress may interrupt it
      // (e.g. a tool call after partial answer text in the same turn).
      if (this.answerStarted) return;
      const key = classifyToolFiller(toolName);
      this.requestFirst(key, 'tool');
      this.startProgress();
    } else if (phase === 'reasoning' || phase === 'composing' || phase === 'judging') {
      if (!this.answerStarted) this.requestFirst('thinking', 'thinking');
    }
  }

  onToolStart(toolName?: string): void {
    if (!this.turnActive) return;
    this.activeTools++;
    if (this.answerStarted) return;
    const key = classifyToolFiller(toolName);
    this.requestFirst(key, 'tool');
    this.startProgress();
  }

  onToolEnd(): void {
    this.activeTools = Math.max(0, this.activeTools - 1);
    if (this.activeTools === 0) this.stopProgress();
  }

  /** Called when any speakable answer text is emitted. */
  onSpeakableText(): void {
    if (!this.turnActive) return;
    this.answerStarted = true;
    this.clearFirstTimer();
    this.clearRetryTimer();
    this.stopProgress();
  }

  /**
   * One-time retry filler for `stream_retry`.
   *
   * A fast upstream 429 on the first retry stays silent (the user has barely
   * waited). Other retries are announced after `retryDelayMs` unless answer
   * text or turn end arrives first; timeouts and fallbacks are already long
   * waits and announce immediately.
   */
  onRetry(info: RetryFillerInfo = {}, phraseOverride?: string): void {
    if (!this.turnActive || this.retrySpoken || this.answerStarted) return;
    if (!this.isKindEnabled('retry') || this.paused || this.retryTimer) return;

    const reason = info.reason ?? 'transient';
    // A first rate-limit retry is usually a fast upstream blip: stay silent
    // only when the planned backoff is short (or unknown, preserving the
    // original heuristic). A long rate-limit backoff is real dead-air the user
    // waits through, so let it be announced via the normal grace timer.
    const firstRateLimit = reason === 'rate_limit' && (info.attempt ?? 1) < 2;
    const fastBackoff = info.delayMs === undefined || info.delayMs <= FAST_FIRST_RETRY_SILENCE_MS;
    if (firstRateLimit && fastBackoff) return;

    const immediate = reason === 'timeout' || info.scope === 'fallback';
    const fixedPhrase = phraseOverride?.trim();
    const speak = (): void => {
      this.retryTimer = undefined;
      if (!this.turnActive || this.answerStarted) return;
      const emitted = fixedPhrase
        ? this.emitFixed(fixedPhrase, 'retry', 'retry')
        : this.emit('retry', 'retry');
      if (emitted) {
        this.retrySpoken = true;
      } else if (this.enabled && !this.paused && this.count < this.maxPerTurn) {
        // Phrase exhausted or suppressed; still count the retry as announced.
        this.retrySpoken = true;
      }
    };

    if (immediate || this.retryDelayMs <= 0) {
      speak();
      return;
    }
    this.retryTimer = setTimeout(speak, this.retryDelayMs);
    this.retryTimer.unref?.();
  }

  /** Barge-in: reset counts/dedupe/cursors/timers but leave already-spoken text alone. */
  onBargeIn(): void {
    this.clearTimers();
    this.used = new Set();
    // Replay the same phrase this turn would have used first, so a retried
    // turn after barge-in is stable (cross-turn/call variety resumes later).
    this.phraseCursor = new Map(this.turnStartCursor);
    this.count = 0;
    this.firstDelivered = false;
    this.firstEmittedThisTurn = false;
    this.retrySpoken = false;
    this.answerStarted = false;
    this.activeTools = 0;
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.clearTimers();
    } else if (
      this.turnActive &&
      !this.firstDelivered &&
      !this.answerStarted &&
      !this.firstTimer &&
      this.enabled &&
      this.count < this.maxPerTurn
    ) {
      this.requestFirst(this.pendingFirstKey, this.pendingFirstReason);
    }
  }

  onTurnEnd(): void {
    this.clearTimers();
    this.turnActive = false;
    this.activeTools = 0;
  }

  dispose(): void {
    this.clearTimers();
    this.turnActive = false;
  }

  private isKindEnabled(key: FillerKey): boolean {
    return this.kinds[fillerKindOf(key)];
  }

  private requestFirst(key: FillerKey, reason: FillerReason): void {
    if (this.answerStarted) return;
    // A disabled kind must not overwrite/cancel an already pending enabled
    // first filler (e.g. thinking is disabled but tool starts later).
    if (!this.isKindEnabled(key)) return;
    this.pendingFirstKey = key;
    this.pendingFirstReason = reason;
    if (!this.enabled || this.paused || !this.turnActive) return;
    if (this.firstDelivered || this.firstEmittedThisTurn || this.firstTimer) return;
    if (this.count >= this.maxPerTurn) return;
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      if (!this.turnActive || this.paused || this.firstDelivered || this.answerStarted) return;
      if (this.count >= this.maxPerTurn) return;
      this.firstDelivered = true;
      this.firstEmittedThisTurn = true;
      this.emit(this.pendingFirstKey, this.pendingFirstReason);
    }, this.firstDelayMs);
    this.firstTimer.unref?.();
  }

  private startProgress(): void {
    if (!this.enabled || this.paused || !this.turnActive || this.answerStarted) return;
    if (!this.isKindEnabled('progress')) return;
    if (this.progressTimer) return;
    this.progressTimer = setInterval(() => {
      if (!this.turnActive || this.paused || this.answerStarted) return;
      if (this.count >= this.maxPerTurn) {
        this.stopProgress();
        return;
      }
      if (!this.emit('progress', 'progress')) {
        // No fresh phrase left (dedupe) or cap reached — stop ticking.
        if (this.count >= this.maxPerTurn) this.stopProgress();
      }
    }, this.progressIntervalMs);
    this.progressTimer.unref?.();
  }

  private stopProgress(): void {
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = undefined;
    }
  }

  private clearFirstTimer(): void {
    if (this.firstTimer) {
      clearTimeout(this.firstTimer);
      this.firstTimer = undefined;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearFirstTimer();
    this.clearRetryTimer();
    this.stopProgress();
  }

  private emit(key: FillerKey, reason: FillerReason): boolean {
    if (!this.canEmit(key)) return false;
    const cursor = this.phraseCursor.get(key) ?? this.rotationSeed;
    const selection = selectFillerWithCursor(this.language, key, this.used, cursor);
    if (!selection) return false;
    this.phraseCursor.set(key, selection.nextCursor);
    return this.dispatch(selection.text, key, reason);
  }

  /** Speak a caller-provided phrase (e.g. a dialogue-local retry reassurance). */
  private emitFixed(text: string, key: FillerKey, reason: FillerReason): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.canEmit(key)) return false;
    return this.dispatch(trimmed, key, reason);
  }

  private canEmit(key: FillerKey): boolean {
    if (!this.enabled || this.paused || !this.turnActive || this.answerStarted) return false;
    if (!this.isKindEnabled(key)) return false;
    if (this.count >= this.maxPerTurn) return false;
    return true;
  }

  private dispatch(text: string, key: FillerKey, reason: FillerReason): boolean {
    this.used.add(text);
    this.count++;
    try {
      this.onFiller(text, key, reason);
    } catch (err) {
      this.logger?.warn?.('voice filler sink failed', err);
    }
    return true;
  }
}
