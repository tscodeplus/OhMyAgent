/**
 * Semantic endpoint / interruption policy for voice turns.
 *
 * Acoustic VAD answers "is a human speaking right now"; this module answers
 * "did they finish their thought, or is a short utterance only a backchannel".
 * It is intentionally lightweight and deterministic (no extra model or remote
 * call) so it works on Termux and can be tuned from replay data.
 */

import type { TurnDetectionConfig } from './config.js';

export type EndpointDecision =
  | {
      action: 'finalize';
      reason: 'disabled' | 'terminal' | 'complete' | 'max_wait' | 'control' | 'empty';
    }
  | {
      action: 'wait';
      reason: 'incomplete_connector' | 'trailing_punctuation' | 'too_short' | 'unfinished';
    };

const BACKCHANNELS_ZH: ReadonlySet<string> = new Set([
  '嗯',
  '嗯嗯',
  '恩',
  '恩恩',
  '哦',
  '哦哦',
  '噢',
  '啊',
  '啊啊',
  '好',
  '好的',
  '好呀',
  '行',
  '行的',
  '对',
  '对呀',
  '对对',
  '是的',
  '是',
  '可以',
  '知道了',
  '明白了',
  '哈哈',
  '呵呵',
  '嗯哼',
  '喔',
]);

const BACKCHANNELS_EN: ReadonlySet<string> = new Set([
  'ok',
  'okay',
  'k',
  'yeah',
  'yea',
  'yep',
  'yup',
  'yes',
  'mm',
  'mmm',
  'mhm',
  'uhhuh',
  'uh huh',
  'right',
  'sure',
  'got it',
  'i see',
  'alright',
  'hmm',
  'hm',
  'huh',
  'ha',
  'haha',
]);

/** Trailing words that strongly imply the speaker is still going to continue. */
const INCOMPLETE_TAIL_RE =
  /(?:然后|但是|不过|因为|所以|还有|比如|例如|像是|就是|那个|这个|以及|或者|而且|如果|虽然|首先|其次|另外|接着|我|我们|你|你们|请|麻烦|帮我|能不能|可不可以|我想|我要|我想问|请问|then|but|because|so|and|or|also|if|when|the|a|an|to|of|for|with|please|can you|could you|i want|i need|let me)$/i;

const TRAILING_CONTINUATION_RE = /(?:[,，、:：;；\-—…~～]|\.{2,}|…+)$/u;
const TERMINAL_RE = /[。.!！?？]"?$/u;
const QUESTION_PARTICLE_RE = /(?:吗|呢|么|嘛|吧)[。.!！?？\s]*$/u;
const STOP_OR_CONTROL_RE =
  /^(?:停(?:下|止|一下)?|别(?:说|讲)了|不要(?:说|讲)了|取消(?:掉)?|算了|stop|cancel|mute|unmute|hangup|hang up|end call|退出|挂断|静音|取消静音)[吧啊呀了。.!！\s]*$/i;

export interface EndpointInput {
  text: string;
  /** Silence elapsed since the last speech frame. */
  silenceMs: number;
  config: TurnDetectionConfig;
  language?: string;
  /** Questions/approvals need a prompt final immediately. */
  immediate?: boolean;
}

function normalized(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function countSpokenChars(text: string): number {
  return text.replace(/\s+/g, '').length;
}

export function countSpokenWords(text: string, language?: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const isEnglish = /^[a-z0-9\s'".,!?;:-]+$/i.test(trimmed);
  if (isEnglish || language?.toLowerCase().startsWith('en')) {
    return trimmed.split(/\s+/).filter(Boolean).length;
  }
  // Chinese: count Han characters plus alphanumeric chunks as words.
  const han = (trimmed.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? [])
    .length;
  const latin = (trimmed.match(/[a-z0-9]+/gi) ?? []).length;
  return han + latin;
}

/** Whole-utterance pure acknowledgements that should not barge in or steer. */
export function isBackchannel(text: string, language?: string): boolean {
  const key = normalized(text).replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '');
  if (!key) return false;
  if (BACKCHANNELS_ZH.has(key)) return true;
  if (BACKCHANNELS_EN.has(key.replace(/\s+/g, ' '))) return true;
  // "嗯嗯好的" style short stacked acknowledgements (no content words).
  if (language?.toLowerCase().startsWith('en')) {
    return /^(?:ok|okay|yeah|yes|mm|mhm|right|sure|alright)(?:\s+(?:ok|okay|yeah|yes|mm|right|sure|alright))*$/.test(
      key,
    );
  }
  return /^[嗯恩哦噢啊好行对是的可以哈喔嗯哼]{1,6}$/.test(key);
}

export function looksIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (TRAILING_CONTINUATION_RE.test(trimmed)) return true;
  return INCOMPLETE_TAIL_RE.test(trimmed.replace(/[\p{P}\p{S}]+$/gu, ''));
}

/**
 * Decide whether an acoustic endpoint should finalize now or wait briefly for
 * the speaker to finish. `silenceMs` is measured from the last speech frame,
 * including the acoustic endpoint silence already elapsed.
 */
export function evaluateEndpoint(input: EndpointInput): EndpointDecision {
  const trimmed = input.text.trim();
  if (!trimmed) {
    if (input.silenceMs >= input.config.maxEndpointSilenceMs || !input.config.semantic) {
      return { action: 'finalize', reason: 'empty' };
    }
    // No ASR text yet: keep the normal acoustic endpoint (do not add a blind
    // wait, which would slow silence/noise turns).
    return { action: 'finalize', reason: 'empty' };
  }
  if (STOP_OR_CONTROL_RE.test(trimmed)) {
    return { action: 'finalize', reason: 'control' };
  }
  if (!input.config.semantic || input.immediate) {
    return { action: 'finalize', reason: 'disabled' };
  }
  if (input.silenceMs >= input.config.maxEndpointSilenceMs) {
    return { action: 'finalize', reason: 'max_wait' };
  }
  // ASR partials often add sentence punctuation at a pause even when the
  // speaker was mid-sentence (Qwen emits "今天。" after only two words). Check
  // obvious unfinished shapes before trusting terminal punctuation.
  if (TRAILING_CONTINUATION_RE.test(trimmed)) {
    return { action: 'wait', reason: 'trailing_punctuation' };
  }
  if (looksIncomplete(trimmed)) {
    return { action: 'wait', reason: 'incomplete_connector' };
  }
  if (TERMINAL_RE.test(trimmed) || QUESTION_PARTICLE_RE.test(trimmed)) {
    return { action: 'finalize', reason: 'terminal' };
  }
  if (isBackchannel(trimmed)) {
    return { action: 'finalize', reason: 'complete' };
  }
  if (countSpokenChars(trimmed) < Math.max(1, input.config.minSpeechChars)) {
    return { action: 'wait', reason: 'too_short' };
  }
  if (countSpokenWords(trimmed, input.language) < Math.max(1, input.config.minSpeechWords)) {
    return { action: 'wait', reason: 'too_short' };
  }
  return { action: 'finalize', reason: 'complete' };
}

export interface InterruptionInput {
  text: string;
  speechDurationMs: number;
  config: TurnDetectionConfig;
  language?: string;
}

/**
 * Whether a candidate utterance should actually count as a barge-in. Pure
 * backchannels ("嗯", "好的", "ok") and very short noises never interrupt.
 */
export function shouldAcceptInterruption(input: InterruptionInput): boolean {
  const trimmed = input.text.trim();
  if (!trimmed) return false;
  if (isBackchannel(trimmed, input.language)) return false;
  if (input.speechDurationMs < input.config.interruptionMinDurationMs) return false;
  if (countSpokenChars(trimmed) < Math.max(1, input.config.interruptionMinChars)) return false;
  return true;
}
