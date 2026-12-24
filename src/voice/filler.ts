/**
 * Filler phrases (zh-CN / en) and the turn-scoped filler scheduler.
 *
 * Shared phrases are selected by phase/tool category, deduped within a turn
 * and capped by `maxPerTurn`. Nothing here hardcodes a provider or model.
 */

import type { VoiceLogger } from './types.js';

export type FillerLanguage = 'zh-CN' | 'en';

export type FillerKey =
  'thinking' | 'tool_search' | 'tool_shell' | 'tool_screen' | 'tool_generic' | 'progress' | 'retry';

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
    thinking: ['嗯，我想一下', '我看一下', '嗯，稍等'],
    tool_search: ['我调工具查一下', '我搜索一下', '我找一下'],
    tool_shell: ['我执行一下', '我运行一下', '我处理一下'],
    tool_screen: ['我看一下屏幕', '我看一下界面', '我看一下当前屏幕'],
    tool_generic: ['我处理一下', '我看一下', '我操作一下'],
    progress: ['还在处理，稍等', '还在进行中，请稍等', '可能还要一会儿，好了我告诉你'],
    retry: ['稍等，我换个方式试试'],
  },
  en: {
    thinking: ['Hmm, let me think.', 'Let me take a look.', 'One moment.'],
    tool_search: ['Let me search for that.', 'Let me look that up.'],
    tool_shell: ['Let me run that.', 'Let me execute that.'],
    tool_screen: ['Let me check the screen.', 'Let me look at the screen.'],
    tool_generic: ['Let me take care of that.', 'Let me look into it.'],
    progress: ['Still working on it, one moment.', 'Still in progress, please hold on.'],
    retry: ['One moment, let me try another way.'],
  },
};

export function resolveFillerLanguage(language?: string): FillerLanguage {
  return language?.toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
}

/** Map a tool name to a natural filler category (never speaks the tool name). */
export function classifyToolFiller(toolName?: string): FillerKey {
  const name = (toolName ?? '').toLowerCase();
  if (!name) return 'tool_generic';
  if (/search|web|query|grep|find|lookup|fetch|browse|research/.test(name)) return 'tool_search';
  if (/bash|shell|exec|terminal|command|cmd|run|code|script/.test(name)) return 'tool_shell';
  if (/computer|screen|desktop|ui|click|browser|vision|window/.test(name)) return 'tool_screen';
  return 'tool_generic';
}

/** First phrase for `key` not yet used this turn; undefined when exhausted. */
export function selectFiller(
  language: FillerLanguage | string,
  key: FillerKey,
  used?: ReadonlySet<string>,
): string | undefined {
  const lang = resolveFillerLanguage(language);
  const catalog = FILLER_CATALOG[lang] ?? FILLER_CATALOG['zh-CN'];
  const phrases = catalog[key] ?? catalog.tool_generic;
  return phrases.find((phrase) => !used?.has(phrase));
}

export type RetryFillerReason = 'timeout' | 'rate_limit' | 'transient';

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
  private readonly onFiller: (text: string, key: FillerKey, reason: FillerReason) => void;
  private readonly logger?: VoiceLogger;

  private firstTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private progressTimer?: ReturnType<typeof setInterval>;
  private used = new Set<string>();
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
    this.kinds = {
      thinking: options.kinds?.thinking ?? true,
      tool: options.kinds?.tool ?? true,
      progress: options.kinds?.progress ?? true,
      retry: options.kinds?.retry ?? true,
    };
    this.onFiller = options.onFiller;
    this.logger = options.logger;
  }

  get emittedCount(): number {
    return this.count;
  }

  startTurn(): void {
    this.clearTimers();
    this.used = new Set();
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
  onRetry(info: RetryFillerInfo = {}): void {
    if (!this.turnActive || this.retrySpoken || this.answerStarted) return;
    if (!this.isKindEnabled('retry') || this.paused || this.retryTimer) return;

    const reason = info.reason ?? 'transient';
    if (reason === 'rate_limit' && (info.attempt ?? 1) < 2) return;

    const immediate = reason === 'timeout' || info.scope === 'fallback';
    const speak = (): void => {
      this.retryTimer = undefined;
      if (!this.turnActive || this.answerStarted) return;
      if (this.emit('retry', 'retry')) {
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

  /** Barge-in: reset counts/dedupe and timers but leave already-spoken text alone. */
  onBargeIn(): void {
    this.clearTimers();
    this.used = new Set();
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
    if (!this.enabled || this.paused || !this.turnActive || this.answerStarted) return false;
    if (!this.isKindEnabled(key)) return false;
    if (this.count >= this.maxPerTurn) return false;
    const text = selectFiller(this.language, key, this.used);
    if (!text) return false;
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
