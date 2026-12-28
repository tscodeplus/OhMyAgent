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
      reason: EndpointWaitReason;
    };

export type EndpointWaitReason =
  'incomplete_connector' | 'trailing_punctuation' | 'too_short' | 'unfinished';

const BACKCHANNELS_ZH: ReadonlySet<string> = new Set([
  '嗯',
  '嗯嗯',
  '嗯呐',
  '嗯呢',
  '嗯哪',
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
  '好嘞',
  '好滴',
  '好哒',
  '好吧',
  '好好',
  '行',
  '行的',
  '行行',
  '行吧',
  '对',
  '对呀',
  '对的',
  '对对',
  '是的',
  '是',
  '是滴',
  '没错',
  '可以',
  '可以的',
  '知道了',
  '明白了',
  '明白',
  '了解',
  '收到',
  '晓得了',
  '哈哈',
  '呵呵',
  '嗯哼',
  '喔',
  '呃',
  '额',
  '唔',
]);

const BACKCHANNELS_EN: ReadonlySet<string> = new Set([
  'ok',
  'okay',
  'k',
  'kk',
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
  'uh-huh',
  'right',
  'sure',
  'got it',
  'i see',
  'i hear you',
  'makes sense',
  'alright',
  'all right',
  'hmm',
  'hm',
  'huh',
  'ha',
  'haha',
  'heh',
  'um',
  'uh',
  'er',
  'erm',
  'ah',
  'oh',
  'totally',
  'exactly',
  'cool',
  'fine',
  'good',
  'great',
  'no problem',
  'no worries',
]);

/**
 * Trailing Chinese words that strongly imply the speaker is still going.
 * Bare single-character `我`/`你` and generic demonstratives `那个`/`这个`/`就是`
 * are intentionally excluded: complete sentences ending in them must not pay
 * the extra semantic-endpoint wait. Multi-word contextual phrases (`我想`,
 * `帮我查`, `就是说`) and clear conjunctions still wait.
 */
const INCOMPLETE_TAIL_ZH_RE =
  /(?:然后那个|就是说|怎么说呢|也就是说|或者说|然后呢|还有就是|我想问一下|我想说|我觉得|我想要|帮我查|帮我找|帮我看|帮我打开|帮我关|帮我发|帮我买|帮我订|帮我搜|帮我改|帮我删|帮我加|帮我设置|帮我提醒|帮我记|帮我说|请帮我|麻烦你|麻烦|能不能|可不可以|要不要|是不是|有没有|然后|但是|不过|因为|所以|还有|比如|例如|譬如|像是|那个什么|以及|或者|而且|并且|同时|如果|要是|假如|虽然|尽管|首先|其次|另外|接着|接下来|我想问|我想|我要|请问|请你|请|帮我|我们|你们)$/;

/** Trailing `的` only signals an unfinished modifier when nothing closed the utterance. */
const INCOMPLETE_TAIL_ZH_WEAK_RE = /的$/;

/** Trailing English words/phrases, with word boundaries so "idea" is not "a". */
const INCOMPLETE_TAIL_EN_RE =
  /\b(?:and then|but also|can you|could you|would you|will you|i want to|i need to|i want|i need|let me|let's|i think|i mean|you know|kind of|sort of|please|then|but|because|so|and|or|also|if|when|while|the|a|an|to|of|for|with|from|at|by|about|into|onto|than|that|which|who|um|uh|er|erm|like|well)$/i;

const TRAILING_CONTINUATION_RE = /(?:[,，、:：;；\-—–…~～]|\.{2,}|…+)$/u;
const TERMINAL_RE = /[。.!！?？]$/u;
const QUESTION_PARTICLE_RE = /(?:吗|呢|么|嘛|吧)$/u;
const STOP_OR_CONTROL_RE =
  /^(?:停(?:下|止|一下)?|别(?:说|讲)了|不要(?:说|讲)了|取消(?:掉)?|算了|stop|cancel|mute|unmute|hangup|hang up|end call|退出|挂断|静音|取消静音)[吧啊呀了。.!！\s]*$/i;

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  '"': '"',
  '“': '”',
  '‘': '’',
  '「': '」',
  '『': '』',
  '(': ')',
  '（': '）',
  '[': ']',
  '【': '】',
  '{': '}',
  '《': '》',
};

const CLOSING_DELIMITERS: ReadonlySet<string> = new Set([
  '"',
  '”',
  '’',
  '」',
  '』',
  ')',
  '）',
  ']',
  '】',
  '}',
  '》',
]);

const EN_FILLER_RE =
  /\b(?:um+|uh+|er+|erm+|ah+|oh+|hmm+|hm+|like|you know|i mean|well|so|actually|basically|just|kind of|sort of|right|okay|ok|yeah|yes|sure|then|and|but|or|the|a|an|is|are|was|were|to|of|for|with)\b/gi;

const ZH_FILLER_RE =
  /(?:嗯+|呃+|额+|唔+|啊+|哦+|噢+|喔+|那个什么|那个|这个|就是|然后|但是|不过|其实|怎么说呢|你知道吧|你知道|对吧|是吧|好吧|行吧)/g;

const BACKGROUND_NOISE_RE =
  /^(?:[\[（(]\s*)?(?:音乐|掌声|笑声|背景音|噪音|静音|沉默|music|applause|laughter|background music|background noise|noise|silence)(?:\s*[\]）)])?$/i;
const ASR_HALLUCINATION_RE =
  /^(?:谢谢(?:观看|收看|大家)|感谢观看|欢迎订阅|请不吝点赞|点赞订阅|字幕由[^，。.!?]{0,20}提供|thank you for watching|thanks for watching|please subscribe|like and subscribe)[。.!！?？\s]*$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function alternation(values: Iterable<string>): string {
  return [...values]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
}

const ZH_BACKCHANNEL_CHUNKS = [
  ...new Set([
    ...BACKCHANNELS_ZH,
    '嗯',
    '恩',
    '哦',
    '噢',
    '啊',
    '哈',
    '喔',
    '好',
    '行',
    '对',
    '是',
  ]),
];
const ZH_BACKCHANNEL_RE = new RegExp(
  `^(?:${alternation(ZH_BACKCHANNEL_CHUNKS)})(?:[\\s\\p{P}\\p{S}]*(?:${alternation(ZH_BACKCHANNEL_CHUNKS)}))*$`,
  'u',
);
const EN_BACKCHANNEL_RE = new RegExp(
  `^(?:${alternation(BACKCHANNELS_EN)})(?:[\\s\\p{P}\\p{S}]+(?:${alternation(BACKCHANNELS_EN)}))*$`,
  'iu',
);

export interface EndpointInput {
  text: string;
  /** Silence elapsed since the last speech frame. */
  silenceMs: number;
  config: TurnDetectionConfig;
  language?: string;
  /** Questions/approvals need a prompt final immediately. */
  immediate?: boolean;
  /**
   * True when `text` is a live ASR partial (the normal semantic-endpoint
   * input). Partial provider punctuation is less trustworthy for short
   * fragments, so terminal punctuation needs a little more content first.
   */
  isPartial?: boolean;
}

function normalized(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function stripOuterWrappers(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 2 && out.length >= 2; i++) {
    const open = out[0]!;
    const close = OPEN_TO_CLOSE[open];
    if (!close || out[out.length - 1] !== close) break;
    const inner = out.slice(1, -1).trim();
    // Avoid unwrapping `"a" then "b"`: only strip when the delimiter does not
    // appear again inside (nested wrappers are rare in ASR output).
    if (!inner || inner.includes(close) || inner.includes(open)) break;
    out = inner;
  }
  return out;
}

function hasUnclosedDelimiter(text: string): boolean {
  const stack: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const expectedClose = OPEN_TO_CLOSE[ch];
    if (expectedClose) {
      stack.push(expectedClose);
      continue;
    }
    if (CLOSING_DELIMITERS.has(ch) && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop();
    }
  }
  return stack.length > 0;
}

function stripTrailingClosers(text: string): string {
  let out = text.trimEnd();
  while (out.length > 0 && CLOSING_DELIMITERS.has(out[out.length - 1]!)) {
    out = out.slice(0, -1).trimEnd();
  }
  return out;
}

function stripTrailingPunctuation(text: string): string {
  return text.replace(/[\p{P}\p{S}\s]+$/gu, '');
}

function endsWithTerminalPunctuation(text: string): boolean {
  const withoutClosers = stripTrailingClosers(text);
  return TERMINAL_RE.test(withoutClosers);
}

function endsWithQuestionParticle(text: string): boolean {
  const withoutClosers = stripTrailingClosers(text);
  const core = withoutClosers.replace(/[。.!！?？\s]+$/u, '');
  return QUESTION_PARTICLE_RE.test(core);
}

function trailingContinuation(text: string): boolean {
  return TRAILING_CONTINUATION_RE.test(stripTrailingClosers(text));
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

function backchannelKey(text: string): string {
  return normalized(text)
    .normalize('NFKC')
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
}

/**
 * Whole-utterance pure acknowledgements that should not barge in or steer.
 * Accepts stacked/separated forms like "嗯，好的" and "okay, got it" while
 * rejecting any utterance that adds content words.
 */
export function isBackchannel(text: string, _language?: string): boolean {
  const key = backchannelKey(text);
  if (!key) return false;
  if (key.length > 80) return false;
  if (BACKCHANNELS_ZH.has(key) || BACKCHANNELS_EN.has(key)) return true;
  return ZH_BACKCHANNEL_RE.test(key) || EN_BACKCHANNEL_RE.test(key);
}

const SUMMON_STEM_ZH =
  '(?:喂|哎|诶|你好|您好|哈喽|嗨|在吗|在么|在呢|在不在|有人吗|听得到吗|能听到吗|听得到|能听到)';
const SUMMON_PARTICLE_ZH = '[呀啊哦啦吗嘛呢]*';
// Anchored whole-utterance hail/presence check. The repeated group accepts
// stacked hails ("喂喂", "在吗在吗") while rejecting any utterance that adds
// request content, e.g. "在吗，帮我查下天气".
const SUMMON_ZH_RE = new RegExp(`^(?:${SUMMON_STEM_ZH}${SUMMON_PARTICLE_ZH})+$`, 'u');
const SUMMON_EN_RE =
  /^(?:hi|hello|hey|yo|hiya|howdy|hallo|are you there|you there|can you hear me|hear me)(?:\s+(?:please|now))*[?.!]*$/i;

/**
 * Whole-utterance presence hail ("在吗/喂/你好/are you there"). Unlike a
 * backchannel ("嗯/好的"), a summon calls for a short deterministic presence
 * ack rather than an Agent turn. Rejects utterances that add request content.
 */
export function isSummonUtterance(text: string, _language?: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const raw = text.normalize('NFKC').toLowerCase().trim();
  if (!raw) return false;
  if (SUMMON_EN_RE.test(raw)) return true;
  const compact = raw.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!compact || compact.length > 12) return false;
  return SUMMON_ZH_RE.test(compact);
}

/** Common non-speech/background ASR outputs (noise tags, stock hallucinations). */
export function isBackgroundNoise(text: string): boolean {
  const key = backchannelKey(text);
  if (!key) return false;
  return BACKGROUND_NOISE_RE.test(key) || ASR_HALLUCINATION_RE.test(key);
}

function substantiveForm(text: string): string {
  let out = normalized(text).normalize('NFKC');
  out = out.replace(EN_FILLER_RE, ' ');
  out = out.replace(ZH_FILLER_RE, ' ');
  out = out.replace(/[\p{P}\p{S}]+/gu, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

export interface SpokenContentIndicators {
  /** Caller-supplied acoustic/context hint that background speech is likely. */
  backgroundSpeech?: boolean;
  /** Optional 0..1 background likelihood from the audio pipeline. */
  backgroundLikelihood?: number;
}

export interface SpokenContentAssessment {
  spokenChars: number;
  spokenWords: number;
  substantiveChars: number;
  substantiveWords: number;
  /** 0..1 deterministic score of how contentful the utterance is. */
  contentStrength: number;
  backchannel: boolean;
  fillerOnly: boolean;
  backgroundNoise: boolean;
  backgroundLikely: boolean;
}

/**
 * Measure spoken content strength after removing fillers/hesitations and
 * punctuation. Pure backchannels and filler-only fragments score near zero;
 * substantive commands ("帮我查一下天气", "wait a second") score high.
 */
export function assessSpokenContent(
  text: string,
  language?: string,
  indicators: SpokenContentIndicators = {},
): SpokenContentAssessment {
  const spokenChars = countSpokenChars(text);
  const spokenWords = countSpokenWords(text, language);
  const substantive = substantiveForm(text);
  const substantiveChars = countSpokenChars(substantive);
  const substantiveWords = countSpokenWords(substantive, language);
  const charScore = Math.min(1, substantiveChars / 6);
  const wordScore = Math.min(1, substantiveWords / 3);
  const contentStrength = Math.round((0.6 * charScore + 0.4 * wordScore) * 100) / 100;
  const backgroundNoise = isBackgroundNoise(text);
  const backgroundLikely =
    indicators.backgroundSpeech === true ||
    (typeof indicators.backgroundLikelihood === 'number' &&
      indicators.backgroundLikelihood >= 0.5) ||
    backgroundNoise;
  return {
    spokenChars,
    spokenWords,
    substantiveChars,
    substantiveWords,
    contentStrength,
    backchannel: isBackchannel(text, language),
    fillerOnly: substantiveChars === 0,
    backgroundNoise,
    backgroundLikely,
  };
}

export function isFillerOnly(text: string, language?: string): boolean {
  if (!text.trim()) return false;
  return assessSpokenContent(text, language).fillerOnly;
}

function incompleteTail(text: string): boolean {
  return INCOMPLETE_TAIL_ZH_RE.test(text) || INCOMPLETE_TAIL_EN_RE.test(text);
}

export function looksIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const unwrapped = stripOuterWrappers(trimmed);
  if (hasUnclosedDelimiter(unwrapped)) return true;
  if (trailingContinuation(unwrapped)) return true;
  const tail = stripTrailingPunctuation(stripTrailingClosers(unwrapped));
  if (!tail) return false;
  if (incompleteTail(tail)) return true;
  // Complete answers commonly end in 的 ("这是对的。"); only wait on an
  // open-ended 的 when no terminal punctuation closed the utterance.
  return INCOMPLETE_TAIL_ZH_WEAK_RE.test(tail) && !endsWithTerminalPunctuation(unwrapped);
}

/**
 * Decide whether an acoustic endpoint should finalize now or wait briefly for
 * the speaker to finish. `silenceMs` is measured from the last speech frame,
 * including the acoustic endpoint silence already elapsed.
 */
export function evaluateEndpoint(input: EndpointInput): EndpointDecision {
  const trimmed = input.text.trim();
  if (!trimmed) {
    return { action: 'finalize', reason: 'empty' };
  }
  const controlText = stripOuterWrappers(trimmed);
  if (STOP_OR_CONTROL_RE.test(controlText)) {
    return { action: 'finalize', reason: 'control' };
  }
  if (!input.config.semantic || input.immediate) {
    return { action: 'finalize', reason: 'disabled' };
  }
  if (input.silenceMs >= input.config.maxEndpointSilenceMs) {
    return { action: 'finalize', reason: 'max_wait' };
  }
  const unwrapped = stripOuterWrappers(trimmed);
  // ASR partials often add sentence punctuation at a pause even when the
  // speaker was mid-sentence (Qwen emits "今天。" after only two words). Check
  // obvious unfinished shapes before trusting terminal punctuation.
  if (trailingContinuation(unwrapped)) {
    return { action: 'wait', reason: 'trailing_punctuation' };
  }
  if (hasUnclosedDelimiter(unwrapped)) {
    return { action: 'wait', reason: 'unfinished' };
  }
  if (looksIncomplete(trimmed)) {
    return { action: 'wait', reason: 'incomplete_connector' };
  }
  const question = endsWithQuestionParticle(trimmed);
  const terminal = endsWithTerminalPunctuation(trimmed);
  if (terminal || question) {
    if (input.isPartial && terminal && !question && !isBackchannel(trimmed, input.language)) {
      const core = stripTrailingPunctuation(stripTrailingClosers(unwrapped));
      const minPartialChars = Math.max(3, Math.max(1, input.config.minSpeechChars) + 1);
      if (countSpokenChars(core) < minPartialChars) {
        return { action: 'wait', reason: 'too_short' };
      }
    }
    return { action: 'finalize', reason: 'terminal' };
  }
  if (isBackchannel(trimmed, input.language)) {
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

export type InterruptionRejectionReason =
  'empty' | 'backchannel' | 'low_content' | 'background' | 'too_short_duration' | 'too_few_chars';

export interface InterruptionInput {
  text: string;
  /** Speech duration for this utterance, when the STT path provides it. */
  speechDurationMs?: number;
  config: TurnDetectionConfig;
  language?: string;
  /** False barge-ins ignored within the recent window. */
  recentFalseInterruptions?: number;
  /** Optional context/acoustic hint that background speech is likely. */
  backgroundSpeech?: boolean;
  /** Optional 0..1 background likelihood from the audio pipeline. */
  backgroundLikelihood?: number;
}

export interface InterruptionAssessment {
  accepted: boolean;
  reason: 'accepted' | InterruptionRejectionReason;
  adaptive: boolean;
  contentStrength: number;
  spokenChars: number;
  spokenWords: number;
  substantiveChars: number;
  requiredDurationMs: number;
  requiredChars: number;
  backchannel: boolean;
  fillerOnly: boolean;
  backgroundLikely: boolean;
  recentFalseInterruptions: number;
}

/**
 * Classify a candidate barge-in. The default (non-adaptive) policy keeps the
 * historical threshold behavior; `adaptiveInterruption` adds content-strength
 * and background/recent-false-interruption safeguards.
 */
export function assessInterruption(input: InterruptionInput): InterruptionAssessment {
  const config = input.config;
  const adaptive = Boolean(config.adaptiveInterruption);
  const text = input.text.trim();
  const recent = Math.min(5, Math.max(0, Math.trunc(input.recentFalseInterruptions ?? 0)));
  const content = assessSpokenContent(text, input.language, {
    ...(input.backgroundSpeech !== undefined ? { backgroundSpeech: input.backgroundSpeech } : {}),
    ...(input.backgroundLikelihood !== undefined
      ? { backgroundLikelihood: input.backgroundLikelihood }
      : {}),
  });
  const baseDuration = Math.max(0, Math.trunc(config.interruptionMinDurationMs));
  const baseChars = Math.max(1, Math.trunc(config.interruptionMinChars));
  let requiredDurationMs = baseDuration;
  let requiredChars = baseChars;

  const make = (
    accepted: boolean,
    reason: 'accepted' | InterruptionRejectionReason,
  ): InterruptionAssessment => ({
    accepted,
    reason,
    adaptive,
    contentStrength: content.contentStrength,
    spokenChars: content.spokenChars,
    spokenWords: content.spokenWords,
    substantiveChars: content.substantiveChars,
    requiredDurationMs,
    requiredChars,
    backchannel: content.backchannel,
    fillerOnly: content.fillerOnly,
    backgroundLikely: content.backgroundLikely,
    recentFalseInterruptions: recent,
  });

  if (!text) return make(false, 'empty');
  if (content.backchannel) return make(false, 'backchannel');

  if (adaptive) {
    const strong =
      content.contentStrength >= 0.8 &&
      !content.backgroundLikely &&
      !content.fillerOnly &&
      recent === 0;
    // Clear substantive speech may pass slightly earlier; ambiguous, filler,
    // background or post-false-interruption speech needs more evidence.
    requiredDurationMs = Math.round(baseDuration * (strong ? 0.85 : 1));
    requiredDurationMs += Math.min(600, recent * 150);
    if (content.contentStrength < 0.5) requiredDurationMs += 150;
    if (content.backgroundLikely) requiredDurationMs += 250;
    requiredChars = baseChars + Math.min(3, recent);
    if (content.contentStrength < 0.5) requiredChars += 1;

    if (content.fillerOnly || content.contentStrength < 0.35) {
      return make(false, 'low_content');
    }
    if (content.backgroundLikely && content.contentStrength < 0.75) {
      return make(false, 'background');
    }
    if (typeof input.speechDurationMs === 'number' && input.speechDurationMs < requiredDurationMs) {
      return make(false, 'too_short_duration');
    }
    if (content.spokenChars < requiredChars) return make(false, 'too_few_chars');
    return make(true, 'accepted');
  }

  // Legacy callers without a duration (e.g. typed text during a barge-in
  // window) only used content checks; keep that behavior exactly.
  if (typeof input.speechDurationMs !== 'number') return make(true, 'accepted');
  if (input.speechDurationMs < requiredDurationMs) return make(false, 'too_short_duration');
  if (content.spokenChars < requiredChars) return make(false, 'too_few_chars');
  return make(true, 'accepted');
}

/**
 * Whether a candidate utterance should actually count as a barge-in. Pure
 * backchannels ("嗯", "好的", "ok") and very short noises never interrupt.
 */
export function shouldAcceptInterruption(input: InterruptionInput): boolean {
  return assessInterruption(input).accepted;
}
