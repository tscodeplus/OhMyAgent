/**
 * Voice output policy: decides what is spoken, what gets a filler, and what is
 * silent while consuming the Agent turn tap events.
 *
 * Reasoning, tool names/args/results/progress and internal notices never reach
 * TTS. Answer text is sanitized, clause-split and emitted as speak deltas;
 * filler timing/dedupe lives in `FillerScheduler`.
 */

import type { VoiceConfig } from './config.js';
import { ClauseSplitter } from './clause-splitter.js';
import {
  FillerScheduler,
  resolveFillerLanguage,
  type FillerKey,
  type FillerReason,
  type RetryFillerInfo,
  type RetryFillerReason,
} from './filler.js';
import { sanitizeForSpeech, SpeechSanitizer, type SpeechSanitizePart } from './speech-sanitizer.js';
import type {
  VoiceCallState,
  VoiceLogger,
  VoiceTurnTapEvent,
  VoiceUserQuestionOption,
} from './types.js';
import { adaptVoiceLogger } from './logging.js';

export type VoiceNoticeReason = 'code' | 'truncated' | 'approval' | 'question' | 'error' | 'notice';

export type VoicePolicyOutput =
  | { kind: 'speak'; segmentId: string; text: string; finalChunk?: boolean }
  | { kind: 'notice'; segmentId: string; text: string; reason: VoiceNoticeReason }
  | { kind: 'filler'; clipKey: FillerKey; text: string; reason: FillerReason }
  | { kind: 'waitUser'; reason: 'approval' | 'question' };

/** Alias matching the draft interface in §11.4. */
export type VoiceDeltas = VoicePolicyOutput;

export type VoiceOutputSink = (delta: VoicePolicyOutput) => void;

export type VoicePolicyState = VoiceCallState | 'idle';

export interface VoiceOutputPolicyOptions {
  output: VoiceConfig['output'];
  language?: string;
  sink?: VoiceOutputSink;
  logger?: VoiceLogger;
  segmentIdPrefix?: string;
  /** Starting filler phrase index; lets separate calls vary first filler. */
  fillerSeed?: number;
}

interface PolicyCopy {
  approvalNotice: string;
  questionIntro: (question: string) => string;
  optionsIntro: (labels: string[]) => string;
  errorNotice: string;
}

const POLICY_COPY: Record<'zh-CN' | 'en', PolicyCopy> = {
  'zh-CN': {
    approvalNotice: '有个操作需要你确认，卡片已经放到屏幕上了。',
    questionIntro: (question) => (question ? `问题：${question}。` : ''),
    optionsIntro: (labels) =>
      labels.length
        ? `选项：${labels.map((label, i) => `${String.fromCharCode(65 + i)} ${label}`).join('，')}。`
        : '',
    errorNotice: '处理时出了点问题，详情我放到屏幕上了。',
  },
  en: {
    approvalNotice: 'An action needs your confirmation. I put the card on the screen.',
    questionIntro: (question) => (question ? `Question: ${question}.` : ''),
    optionsIntro: (labels) =>
      labels.length
        ? `Options: ${labels.map((label, i) => `${String.fromCharCode(65 + i)} ${label}`).join(', ')}.`
        : '',
    errorNotice: 'Something went wrong while processing. I put the details on the screen.',
  },
};

function strField(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function parseRetryFillerInfo(evt: Record<string, unknown>): RetryFillerInfo {
  let raw: unknown = evt.data;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  if (!rec) return {};
  const reason = rec.reason;
  const validReason: RetryFillerReason | undefined =
    reason === 'timeout' || reason === 'rate_limit' || reason === 'transient' ? reason : undefined;
  const scope = rec.scope === 'fallback' || rec.scope === 'retry' ? rec.scope : undefined;
  const attempt = typeof rec.attempt === 'number' ? rec.attempt : undefined;
  const delayMs = typeof rec.delayMs === 'number' ? rec.delayMs : undefined;
  return {
    ...(scope ? { scope } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(delayMs !== undefined ? { delayMs } : {}),
    ...(validReason ? { reason: validReason } : {}),
  };
}

export function parseVoiceQuestionOptions(raw: unknown): VoiceUserQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: VoiceUserQuestionOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === 'string' ? rec.label : undefined;
    if (!label) continue;
    const value = typeof rec.value === 'string' && rec.value ? rec.value : label;
    const description = typeof rec.description === 'string' ? rec.description : undefined;
    out.push({ label, value, ...(description ? { description } : {}) });
  }
  return out;
}

export class VoiceOutputPolicy {
  private readonly output: VoiceConfig['output'];
  private readonly copy: PolicyCopy;
  private readonly language: string;
  private readonly logger?: VoiceLogger;
  private readonly segmentIdPrefix: string;
  private readonly sanitizer: SpeechSanitizer;
  private readonly splitter: ClauseSplitter;
  private readonly scheduler: FillerScheduler;

  private sink: VoiceOutputSink;
  private segmentSeq = 0;
  private state: VoicePolicyState = 'idle';
  private activeTurn = false;
  private errorNoticeEmitted = false;

  private pendingApproval?: { requestId: string };
  private pendingQuestion?: {
    requestId: string;
    question: string;
    options: VoiceUserQuestionOption[];
  };
  private notifiedApprovals = new Set<string>();

  constructor(options: VoiceOutputPolicyOptions) {
    this.output = options.output;
    this.language = options.language ?? 'zh-CN';
    this.copy = POLICY_COPY[resolveFillerLanguage(this.language)];
    this.logger = adaptVoiceLogger(options.logger);
    this.segmentIdPrefix = options.segmentIdPrefix ?? 'seg';
    this.sink = options.sink ?? (() => {});
    this.splitter =
      this.output.firstClauseMaxChars !== undefined
        ? new ClauseSplitter({ firstMaxChars: this.output.firstClauseMaxChars })
        : new ClauseSplitter();
    this.sanitizer = new SpeechSanitizer({
      language: this.language,
      maxSpeakChars: this.output.maxSpeakChars,
    });
    this.scheduler = new FillerScheduler({
      enabled: this.output.filler.enabled,
      firstDelayMs: this.output.filler.firstDelayMs,
      retryDelayMs: this.output.filler.retryDelayMs,
      progressIntervalMs: this.output.filler.progressIntervalMs,
      maxPerTurn: this.output.filler.maxPerTurn,
      kinds: this.output.filler.kinds,
      language: this.language,
      rotationSeed: options.fillerSeed,
      onFiller: (text, key, reason) => this.handleFiller(text, key, reason),
      logger: this.logger,
    });
  }

  setSink(sink: VoiceOutputSink): void {
    this.sink = sink;
  }

  getState(): VoicePolicyState {
    return this.state;
  }

  onTurnStart(): void {
    this.sanitizer.reset();
    this.splitter.reset();
    this.errorNoticeEmitted = false;
    this.notifiedApprovals.clear();
    this.pendingApproval = undefined;
    this.activeTurn = true;
    this.state = 'thinking';
    this.scheduler.setPaused(false);
    this.scheduler.startTurn();
  }

  onEvent(evt: VoiceTurnTapEvent): void {
    if (!evt || typeof evt.type !== 'string') return;
    switch (evt.type) {
      case 'turn_start':
        this.onTurnStart();
        return;
      case 'phase': {
        const phase = strField(evt, 'phase');
        const toolName = strField(evt, 'toolName', 'tool_name');
        this.scheduler.onPhase(phase, toolName);
        return;
      }
      case 'reasoning':
      case 'reasoning_delta':
      case 'thinking':
        // Never speak reasoning; only phase drives the thinking filler.
        return;
      case 'tool_call_start': {
        const toolName = strField(evt, 'toolName', 'tool_name', 'name');
        this.scheduler.onToolStart(toolName);
        return;
      }
      case 'tool_call_end':
        this.scheduler.onToolEnd();
        return;
      case 'tool_progress':
        // High-frequency tool progress is silent.
        return;
      case 'stream_retry':
        this.scheduler.onRetry(parseRetryFillerInfo(evt));
        return;
      case 'text_delta': {
        const delta = strField(evt, 'data', 'text', 'delta') ?? '';
        this.handleTextDelta(delta);
        return;
      }
      case 'approval_required': {
        const requestId = strField(evt, 'requestId', 'approvalId', 'approval_id');
        const risk = strField(evt, 'risk');
        this.onApprovalRequired({ requestId, risk });
        return;
      }
      case 'approval_resolved': {
        const requestId = strField(evt, 'requestId', 'approvalId', 'approval_id');
        this.onApprovalResolved(requestId);
        return;
      }
      case 'user_question': {
        const requestId = strField(evt, 'requestId', 'request_id') ?? '';
        const question = strField(evt, 'question') ?? '';
        this.onQuestion({
          requestId,
          question,
          options: parseVoiceQuestionOptions(evt.options),
        });
        return;
      }
      case 'user_question_resolved': {
        const requestId = strField(evt, 'requestId', 'request_id');
        this.onQuestionResolved(requestId);
        return;
      }
      case 'done':
        this.onTurnEnd();
        return;
      case 'error': {
        const error = strField(evt, 'error', 'message') ?? '';
        if (/^aborted$/i.test(error.trim())) {
          this.onAborted();
          return;
        }
        this.handleError();
        return;
      }
      case 'aborted':
        this.onAborted();
        return;
      default:
        // skill/model/guard/usage/etc. are internal and silent.
        return;
    }
  }

  onApprovalRequired(info: { requestId?: string; risk?: string }): void {
    const requestId = info.requestId ?? 'approval';
    if (this.notifiedApprovals.has(requestId)) return;
    this.notifiedApprovals.add(requestId);
    this.pendingApproval = { requestId };
    this.state = 'waiting_user';
    this.scheduler.setPaused(true);
    this.emit({ kind: 'waitUser', reason: 'approval' });
    if (this.output.speakApprovalNotice) {
      this.emit({
        kind: 'notice',
        segmentId: this.nextSegmentId(),
        text: this.copy.approvalNotice,
        reason: 'approval',
      });
    }
  }

  onApprovalResolved(requestId?: string): void {
    if (requestId) this.notifiedApprovals.delete(requestId);
    if (!this.pendingApproval) return;
    if (requestId && this.pendingApproval.requestId !== requestId) return;
    this.pendingApproval = undefined;
    if (!this.pendingQuestion) {
      this.scheduler.setPaused(false);
      this.state = this.activeTurn ? 'thinking' : 'idle';
    }
  }

  onQuestion(info: {
    requestId: string;
    question: string;
    options?: VoiceUserQuestionOption[];
  }): void {
    if (this.pendingQuestion && this.pendingQuestion.requestId === info.requestId) return;
    const options = (info.options ?? []).slice(0, 4);
    this.pendingQuestion = { requestId: info.requestId, question: info.question, options };
    this.state = 'waiting_user';
    this.scheduler.setPaused(true);
    this.emit({ kind: 'waitUser', reason: 'question' });
    if (!this.output.speakQuestions) return;

    const question = this.cleanForNotice(info.question, 400);
    const labels = options
      .map((option) => this.cleanForNotice(option.label, 80))
      .filter((label) => label.length > 0);
    const speech = `${this.copy.questionIntro(question)}${this.copy.optionsIntro(labels)}`;
    if (speech.trim()) {
      this.emit({
        kind: 'notice',
        segmentId: this.nextSegmentId(),
        text: speech,
        reason: 'question',
      });
    }
  }

  onQuestionResolved(requestId?: string): void {
    if (!this.pendingQuestion) return;
    if (requestId && this.pendingQuestion.requestId !== requestId) return;
    this.pendingQuestion = undefined;
    if (!this.pendingApproval) {
      this.scheduler.setPaused(false);
      this.state = this.activeTurn ? 'thinking' : 'idle';
    }
  }

  /**
   * Mark that speakable text was emitted outside the sanitizer path (dialogue
   * narration / ack speech): cancel the pending first-delay filler and stop
   * progress fillers without emitting any policy output.
   */
  markSpokenText(): void {
    this.scheduler.onSpeakableText();
  }

  /**
   * Dialogue-mode `stream_retry`: the foreground brain normally suppresses
   * legacy retry fillers and lets semantic narration own progress, but the
   * narrator shares the same throttled model and can stay silent for a whole
   * provider backoff/fallback. Play one local, model-independent reassurance
   * through the retry filler gating (grace delay, once-per-turn, kind/pause/cap
   * and answer cancellation), using the dialogue-provided phrase.
   */
  notifyDialogueRetry(data: unknown, phraseOverride?: string): void {
    this.scheduler.onRetry(
      parseRetryFillerInfo({ data } as Record<string, unknown>),
      phraseOverride,
    );
  }

  /** Barge-in: reset filler counts/pending timers, keep already-spoken text. */
  onBargeIn(): void {
    this.scheduler.onBargeIn();
    this.splitter.reset();
    this.state = this.activeTurn ? 'thinking' : 'listening';
  }

  onTurnEnd(): void {
    const parts = this.sanitizer.flush();
    this.consumeSanitizedParts(parts);
    this.flushSplitter();
    this.scheduler.onTurnEnd();
    this.activeTurn = false;
    this.state = this.pendingApproval || this.pendingQuestion ? 'waiting_user' : 'idle';
  }

  onAborted(): void {
    this.splitter.reset();
    this.sanitizer.reset();
    this.scheduler.onTurnEnd();
    this.activeTurn = false;
    this.state = 'idle';
  }

  dispose(): void {
    this.scheduler.dispose();
    this.sanitizer.reset();
    this.splitter.reset();
    this.activeTurn = false;
    this.state = 'idle';
  }

  private handleTextDelta(delta: string): void {
    if (!delta) return;
    const parts = this.sanitizer.push(delta);
    this.consumeSanitizedParts(parts);
  }

  private consumeSanitizedParts(parts: SpeechSanitizePart[]): void {
    for (const part of parts) {
      if (part.type === 'notice') {
        // Preserve ordering: flush any preceding clause before the notice.
        this.flushSplitter();
        this.emit({
          kind: 'notice',
          segmentId: this.nextSegmentId(),
          text: part.text,
          reason: part.reason ?? 'code',
        });
        continue;
      }
      if (!part.text) continue;
      // Speakable answer text arrived (even if the splitter still holds it for
      // punctuation/length): the first-delay filler must not fire anymore.
      if (part.text.trim()) {
        this.scheduler.onSpeakableText();
      }
      const clauses = this.splitter.push(part.text);
      this.emitClauses(clauses);
    }
  }

  private flushSplitter(): void {
    this.emitClauses(this.splitter.flush());
  }

  /**
   * Enqueue already-sanitized, length-bounded spoken prose (an LLM spoken
   * digest) through the shared clause splitter/caption/sink path, WITHOUT the
   * raw-answer SpeechSanitizer truncation and its "content on screen" notice.
   * Digest text is writer-produced plain speech with its own maxChars budget;
   * the legacy raw-output cap is tuned for verbatim model answers and would
   * re-cut a valid digest. The following `done` event still flushes clauses
   * and ends the turn.
   */
  speakPrepared(text: string): void {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) return;
    this.emitClauses(this.splitter.push(trimmed));
  }

  private emitClauses(clauses: string[]): void {
    for (const clause of clauses) {
      const text = clause.trim();
      if (!text) continue;
      this.scheduler.onSpeakableText();
      this.state = 'speaking';
      this.emit({ kind: 'speak', segmentId: this.nextSegmentId(), text });
    }
  }

  private handleFiller(text: string, key: FillerKey, reason: FillerReason): void {
    if (this.state === 'waiting_user' || this.pendingApproval || this.pendingQuestion) return;
    this.emit({ kind: 'filler', clipKey: key, text, reason });
  }

  private handleError(): void {
    this.splitter.reset();
    this.sanitizer.reset();
    this.scheduler.onTurnEnd();
    this.activeTurn = false;
    if (this.errorNoticeEmitted) return;
    this.errorNoticeEmitted = true;
    this.emit({
      kind: 'notice',
      segmentId: this.nextSegmentId(),
      text: this.copy.errorNotice,
      reason: 'error',
    });
    this.state = 'speaking';
  }

  private cleanForNotice(text: string, maxChars: number): string {
    return sanitizeForSpeech(text, {
      language: this.language,
      maxSpeakChars: maxChars,
    }).text.trim();
  }

  private nextSegmentId(): string {
    return `${this.segmentIdPrefix}-${++this.segmentSeq}`;
  }

  private emit(delta: VoicePolicyOutput): void {
    try {
      this.sink(delta);
    } catch (err) {
      this.logger?.warn?.('voice output sink failed', err);
    }
  }
}
