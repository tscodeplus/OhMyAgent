/**
 * Pure decisions for speculative voice turns (§15.1).
 *
 * A stable ASR partial may start the Agent turn before the final transcript
 * arrives; the final then either confirms (punctuation/trivial ASR variants
 * only) or discards it as materially changed. Everything here is deterministic
 * and side-effect free so the session's timing/cancellation logic stays thin
 * and the policy can be unit-tested without WebSocket or provider fakes.
 */

export interface SpeculativeTurnConfig {
  enabled: boolean;
  debounceMs: number;
  minChars: number;
}

/** Trimmed raw transcript plus normalized identity for one partial stability window. */
export interface SpeculativePartialProgress {
  transcript: string;
  normalized: string;
  firstSeenAt: number;
  lastSeenAt: number;
  repeats: number;
}

export type SpeculativePartialDecision =
  | { action: 'ignore'; reason: 'disabled' | 'empty' | 'too_short' }
  | {
      action: 'watch';
      progress: SpeculativePartialProgress;
      /** Present once the same normalized partial has repeated; timer to stability. */
      timerDelayMs?: number;
    }
  | { action: 'start'; progress: SpeculativePartialProgress };

export type SpeculativeFinalDecision =
  | {
      action: 'adopt';
      reason: 'exact' | 'trivial';
      normalizedSpeculative: string;
      normalizedFinal: string;
    }
  | {
      action: 'discard';
      reason: 'empty' | 'changed';
      normalizedSpeculative: string;
      normalizedFinal: string;
    };

const CJK_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const CJK_UNITS: Record<string, number> = {
  十: 10,
  百: 100,
  千: 1000,
  万: 10000,
};

const CJK_NUMBER_RUN_RE = /[零〇一二两三四五六七八九十百千万]+/gu;
const NUMBER_CLASSIFIER_RE = /^[个位条只次天年月日周岁块元点分秒层楼步]/u;
const LEADING_INTERJECTION_RE = /^(?:嗯+|恩+|呃+|额+|啊+|哦+|噢+)/u;
const TRAILING_PARTICLE_RE = /(?:啊+|呀+|呢+|吧+|嘛+|哦+|噢+|嗯+|呃+|额+)$/u;

function chineseRunToArabic(run: string): string {
  const chars = [...run];
  if (chars.every((ch) => ch in CJK_DIGITS)) {
    return chars.map((ch) => String(CJK_DIGITS[ch])).join('');
  }
  let total = 0;
  let section = 0;
  let number = 0;
  for (const ch of chars) {
    if (ch in CJK_DIGITS) {
      number = CJK_DIGITS[ch]!;
      continue;
    }
    const unit = CJK_UNITS[ch];
    if (unit === undefined) continue;
    if (unit === 10000) {
      total = (total + section + number) * unit;
      section = 0;
      number = 0;
      continue;
    }
    if (number === 0) number = 1;
    section += number * unit;
    number = 0;
  }
  return String(total + section + number);
}

/**
 * Canonical text used for both stability and final equivalence checks:
 * full-width/case/punctuation/whitespace stripped, spoken leading/trailing
 * particles dropped, and simple Chinese numerals folded to Arabic digits.
 */
export function normalizeSpeculativeText(text: string): string {
  if (typeof text !== 'string') return '';
  let normalized = text.normalize('NFKC').toLowerCase();
  normalized = normalized.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!normalized) return '';
  // Only fold numeral runs that clearly act as numbers (whole reply, ordinal,
  // or before a classifier/unit) so words like "一下"/"一起" stay untouched.
  normalized = normalized.replace(CJK_NUMBER_RUN_RE, (run, offset: number, whole: string) => {
    const before = whole.slice(0, offset);
    const after = whole.slice(offset + run.length);
    const isOrdinal = /第$/u.test(before) && NUMBER_CLASSIFIER_RE.test(after);
    const isWholeNumber = before.length === 0 && after.length === 0;
    const isQuantity = NUMBER_CLASSIFIER_RE.test(after);
    return isOrdinal || isWholeNumber || isQuantity ? chineseRunToArabic(run) : run;
  });
  normalized = normalized.replace(LEADING_INTERJECTION_RE, '');
  normalized = normalized.replace(TRAILING_PARTICLE_RE, '');
  return normalized;
}

/** Minimum normalized length for a partial to be worth speculating on. */
export function hasUsableSpeculativeText(text: string, minChars: number): boolean {
  return normalizeSpeculativeText(text).length >= Math.max(1, minChars);
}

/**
 * Feed one ASR partial into the stability window. A partial becomes `start`
 * only after the same normalized text repeats and stays unchanged for the
 * debounce. `timerDelayMs` lets the session start speculation once the window
 * elapses even if the provider sends no further identical partial.
 */
export function evaluateSpeculativePartial(input: {
  text: string;
  now: number;
  previous?: SpeculativePartialProgress;
  config: SpeculativeTurnConfig;
}): SpeculativePartialDecision {
  const { text, now, previous, config } = input;
  if (!config.enabled) return { action: 'ignore', reason: 'disabled' };
  const transcript = (text ?? '').trim();
  if (!transcript) return { action: 'ignore', reason: 'empty' };
  const normalized = normalizeSpeculativeText(transcript);
  if (!normalized) return { action: 'ignore', reason: 'empty' };
  if (normalized.length < Math.max(1, config.minChars)) {
    return { action: 'ignore', reason: 'too_short' };
  }

  const same = previous && previous.normalized === normalized;
  const progress: SpeculativePartialProgress = same
    ? {
        transcript,
        normalized,
        firstSeenAt: previous.firstSeenAt,
        lastSeenAt: now,
        repeats: previous.repeats + 1,
      }
    : {
        transcript,
        normalized,
        firstSeenAt: now,
        lastSeenAt: now,
        repeats: 1,
      };

  if (progress.repeats < 2) {
    return { action: 'watch', progress };
  }
  const elapsed = Math.max(0, now - progress.firstSeenAt);
  if (elapsed >= config.debounceMs) {
    return { action: 'start', progress };
  }
  return {
    action: 'watch',
    progress,
    timerDelayMs: Math.max(1, config.debounceMs - elapsed),
  };
}

/** Re-evaluate the stability window when its debounce timer fires. */
export function evaluateSpeculativePartialTimer(input: {
  progress: SpeculativePartialProgress;
  now: number;
  config: SpeculativeTurnConfig;
}): SpeculativePartialDecision {
  const { progress, now, config } = input;
  if (!config.enabled) return { action: 'ignore', reason: 'disabled' };
  if (!progress.normalized) return { action: 'ignore', reason: 'empty' };
  if (progress.normalized.length < Math.max(1, config.minChars)) {
    return { action: 'ignore', reason: 'too_short' };
  }
  if (progress.repeats < 2) return { action: 'watch', progress };
  const elapsed = Math.max(0, now - progress.firstSeenAt);
  if (elapsed >= config.debounceMs) {
    return { action: 'start', progress };
  }
  return {
    action: 'watch',
    progress,
    timerDelayMs: Math.max(1, config.debounceMs - elapsed),
  };
}

/**
 * Compare the ASR final with the partial that launched the speculative turn.
 * Only punctuation/whitespace/trivial variants are adopted; any substantive
 * correction (or an empty final) discards the speculative turn.
 */
export function classifySpeculativeFinal(
  speculativeText: string,
  finalText: string,
): SpeculativeFinalDecision {
  const normalizedSpeculative = normalizeSpeculativeText(speculativeText);
  const normalizedFinal = normalizeSpeculativeText(finalText ?? '');
  if (!normalizedFinal) {
    return { action: 'discard', reason: 'empty', normalizedSpeculative, normalizedFinal };
  }
  if (!normalizedSpeculative) {
    return { action: 'discard', reason: 'changed', normalizedSpeculative, normalizedFinal };
  }
  if (normalizedSpeculative === normalizedFinal) {
    return {
      action: 'adopt',
      reason: (speculativeText ?? '').trim() === (finalText ?? '').trim() ? 'exact' : 'trivial',
      normalizedSpeculative,
      normalizedFinal,
    };
  }
  return { action: 'discard', reason: 'changed', normalizedSpeculative, normalizedFinal };
}
