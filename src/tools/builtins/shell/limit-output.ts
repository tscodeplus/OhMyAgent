// ---------------------------------------------------------------------------
// Shell output shaping — head + tail, never head-only
//
// The capture layer (`CappedStreamCapture`) already keeps the first and last
// part of a stream and counts what it dropped. The display layer used to throw
// that away with a plain `slice(0, max)`, so every long build log reached the
// model as its opening lines only — precisely the part that never carries the
// verdict. Failures, test summaries and stack traces live at the end.
//
// Head and tail matter for different reasons in a long command: the head shows
// what ran, the tail shows how it ended. Both halves are kept; the middle is
// what gets dropped, and the notice says so.
// ---------------------------------------------------------------------------

import { i18n } from '../../../i18n/index.js';

/** Separators (`\n\n`) around the notice, counted inside the budget. */
const NOTICE_SEPARATORS = 4;

export interface LimitedOutput {
  /** Text to hand the model: head, omission notice, tail. */
  text: string;
  truncated: boolean;
  omittedChars: number;
}

/**
 * Split a `maxChars` budget between the head and the tail of `text`.
 *
 * The budget counts characters, like every other output cap in this gateway.
 */
export function limitOutputHeadTail(text: string, maxChars: number): LimitedOutput {
  if (text.length <= maxChars) return { text, truncated: false, omittedChars: 0 };

  // The notice is part of the string handed to the model, so it comes out of
  // the same budget — otherwise a "capped" output is capped plus a line and a
  // fixed budget stops being fixed. The notice embeds the omitted count, whose
  // digit count depends on itself, so settle in at most a couple of passes.
  let notice = i18n.t('tools-builtins:shell.headTailOmitted', { count: text.length - maxChars });
  let budget = maxChars - notice.length - NOTICE_SEPARATORS;
  if (budget <= 0) {
    // Pathological cap: the notice alone is longer than the whole budget. There
    // is nothing readable to keep, so say what happened instead of blowing the
    // cap it was supposed to respect.
    return { text: notice.slice(0, maxChars), truncated: true, omittedChars: text.length };
  }
  for (let pass = 0; pass < 3; pass++) {
    const nextNotice = i18n.t('tools-builtins:shell.headTailOmitted', {
      count: text.length - budget,
    });
    const nextBudget = maxChars - nextNotice.length - NOTICE_SEPARATORS;
    // The next budget can go non-positive if the digit count just grew; keep
    // the previous (valid) split rather than slicing negative lengths.
    if (nextBudget <= 0) break;
    const settled = nextNotice.length === notice.length;
    notice = nextNotice;
    budget = nextBudget;
    if (settled) break;
  }

  const headChars = Math.ceil(budget / 2);
  const tailChars = Math.max(budget - headChars, 0);
  const omittedChars = text.length - headChars - tailChars;

  return {
    text: `${text.slice(0, headChars)}\n\n${notice}\n\n${text.slice(text.length - tailChars)}`,
    truncated: true,
    omittedChars,
  };
}
