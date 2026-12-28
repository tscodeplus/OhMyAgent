/**
 * Speech sanitizer: turns model output into text that is safe to read aloud.
 *
 * Strips Markdown (headings, emphasis, list markers, tables), code fences and
 * inline code, URLs and Markdown links, emoji, residual `<think>` / `<plan>` /
 * DSML tags. A code block becomes a single "put it on the screen" notice and a
 * reply longer than `maxSpeakChars` is truncated with one notice.
 *
 * Both a streaming `SpeechSanitizer` (push/flush/reset) and a one-shot
 * `sanitizeForSpeech` helper are exported.
 */

import { trailingTokenPrefix } from './clause-splitter.js';

export type SpeechNoticeReason = 'code' | 'truncated';

export interface SpeechSanitizePart {
  type: 'text' | 'notice';
  text: string;
  reason?: SpeechNoticeReason;
}

export interface SpeechSanitizeOptions {
  language?: string;
  maxSpeakChars?: number;
  codeBlockNotice?: string;
  truncationNotice?: string;
}

export interface SpeechSanitizeResult {
  text: string;
  notices: Array<{ reason: SpeechNoticeReason; text: string }>;
  truncated: boolean;
  codeBlockNoticeEmitted: boolean;
}

interface SpeechNoticeCopy {
  codeBlock: string;
  truncation: string;
}

const SPEECH_NOTICES: Record<'zh-CN' | 'en', SpeechNoticeCopy> = {
  'zh-CN': {
    codeBlock: '代码我放到屏幕上了',
    truncation: '内容比较多，我放到屏幕上了',
  },
  en: {
    codeBlock: 'I put the code on the screen.',
    truncation: 'The reply is long, so I put the rest on the screen.',
  },
};

function resolveLanguage(language?: string): 'zh-CN' | 'en' {
  return language?.toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
}

const SPECIAL_TAG_TOKENS = [
  '<think>',
  '</think>',
  '<plan>',
  '</plan>',
  '<|',
  '<｜',
  '<dsml',
  '</dsml',
];

const URL_PREFIXES = ['https://', 'http://', 'www.'];

const URL_BODY_RE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]$/;

const LINK_HOLD_MAX_CHARS = 128;
const EMPHASIS_HOLD_MAX_CHARS = 64;

function isAsciiAlnum(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function findEmphasisClose(raw: string, open: number, run: number, ch: string): number {
  for (let j = open + run; j < raw.length; j++) {
    if (raw[j] !== ch) continue;
    let closeRun = 0;
    while (j + closeRun < raw.length && raw[j + closeRun] === ch) closeRun++;
    if (
      closeRun === run &&
      j > open + run &&
      !/\s/.test(raw[j - 1]!) &&
      !isAsciiAlnum(raw[j + closeRun])
    ) {
      return j;
    }
    j += closeRun - 1;
  }
  return -1;
}

const EMOJI_RE =
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u{1F3FB}-\u{1F3FF}]|\uFE0F|\uFE0E|\u200D|\u20E3)$/u;

const CLOSING_FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/;

function isPartialSpecialTag(remainder: string): boolean {
  const lower = remainder.toLowerCase();
  if (SPECIAL_TAG_TOKENS.some((token) => token.startsWith(lower))) return true;
  // Potential HTML/DSML tag split across deltas (e.g. "<di", "</sum").
  if (/^<\/?[a-zA-Z][a-zA-Z0-9-]*$/.test(remainder)) return true;
  return false;
}

const SENTENCE_TERMINATORS = '。！？!?…';
const CLOSING_PUNCTUATION = '”’"\')）]】》';

/**
 * Index just past the last complete sentence inside `text`.
 *
 * Used when truncating at `maxSpeakChars`: stopping after a sentence is much
 * friendlier to listen to than cutting off mid-clause. Trailing closing quotes
 * and brackets stay with the sentence. A bare English period only counts at a
 * boundary (end of slice or followed by whitespace), so decimals like `3.14`
 * are not mistaken for sentence ends.
 */
function lastSentenceBoundary(text: string): number {
  let boundary = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    let hit = SENTENCE_TERMINATORS.includes(ch);
    if (!hit && ch === '.' && (i + 1 >= text.length || /\s/.test(text[i + 1]!))) {
      hit = true;
    }
    if (!hit) continue;
    let end = i + 1;
    while (end < text.length && CLOSING_PUNCTUATION.includes(text[end]!)) end++;
    boundary = end;
    i = end - 1;
  }
  return boundary;
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  const match = CLOSING_FENCE_RE.exec(line);
  if (!match) return false;
  const run = match[1];
  return run[0] === fenceChar && run.length >= fenceLen;
}

export class SpeechSanitizer {
  private readonly maxSpeakChars: number;
  private readonly codeBlockNotice: string;
  private readonly truncationNotice: string;

  private raw = '';
  private lineStart = true;
  private thinkDepth = 0;
  private planDepth = 0;
  private dsmlMarker: string | null = null;
  private inCodeFence = false;
  private fenceChar = '`';
  private fenceLen = 3;
  private inUrl = false;
  private urlPrefixHeld = false;

  private spokenChars = 0;
  private truncated = false;
  private truncationNoticeEmitted = false;
  private codeNoticeEmitted = false;

  constructor(options: SpeechSanitizeOptions = {}) {
    const copy = SPEECH_NOTICES[resolveLanguage(options.language)];
    this.maxSpeakChars =
      options.maxSpeakChars && options.maxSpeakChars > 0 ? options.maxSpeakChars : 1200;
    this.codeBlockNotice = options.codeBlockNotice ?? copy.codeBlock;
    this.truncationNotice = options.truncationNotice ?? copy.truncation;
  }

  push(delta: string): SpeechSanitizePart[] {
    if (!delta) return [];
    this.raw += delta;
    const parts: SpeechSanitizePart[] = [];
    this.process(false, parts);
    return parts;
  }

  flush(): SpeechSanitizePart[] {
    const parts: SpeechSanitizePart[] = [];
    this.process(true, parts);
    return parts;
  }

  reset(): void {
    this.raw = '';
    this.lineStart = true;
    this.thinkDepth = 0;
    this.planDepth = 0;
    this.dsmlMarker = null;
    this.inCodeFence = false;
    this.fenceChar = '`';
    this.fenceLen = 3;
    this.inUrl = false;
    this.urlPrefixHeld = false;
    this.spokenChars = 0;
    this.truncated = false;
    this.truncationNoticeEmitted = false;
    this.codeNoticeEmitted = false;
  }

  private process(final: boolean, parts: SpeechSanitizePart[]): void {
    let raw = this.raw;
    let i = 0;
    let textBuf = '';

    const flushText = (): void => {
      if (!textBuf) return;
      const chunk = textBuf;
      textBuf = '';
      if (this.truncated) return;
      const remaining = this.maxSpeakChars - this.spokenChars;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          const allowed = chunk.slice(0, remaining);
          // Prefer a clean sentence end within the budget; fall back to the
          // hard character cut when the chunk has no sentence boundary yet.
          const boundary = lastSentenceBoundary(allowed);
          const cut = boundary > 0 ? boundary : allowed.length;
          if (cut > 0) {
            parts.push({ type: 'text', text: chunk.slice(0, cut) });
            this.spokenChars += cut;
          }
        }
        this.truncated = true;
        if (!this.truncationNoticeEmitted) {
          this.truncationNoticeEmitted = true;
          parts.push({ type: 'notice', reason: 'truncated', text: this.truncationNotice });
        }
        return;
      }
      parts.push({ type: 'text', text: chunk });
      this.spokenChars += chunk.length;
    };

    const emitNotice = (reason: SpeechNoticeReason, text: string): void => {
      flushText();
      parts.push({ type: 'notice', reason, text });
    };

    const finish = (): void => {
      flushText();
    };

    while (i < raw.length) {
      const remainder = raw.slice(i);

      // --- URL skip state -------------------------------------------------
      if (this.inUrl) {
        const ch = raw[i]!;
        if (ch === '\n') {
          this.inUrl = false;
          textBuf += '\n';
          i++;
          this.lineStart = true;
          continue;
        }
        if (/\s/.test(ch)) {
          this.inUrl = false;
          textBuf += ' ';
          i++;
          continue;
        }
        if (')]}'.includes(ch)) {
          this.inUrl = false;
          i++;
          continue;
        }
        if (',;'.includes(ch)) {
          this.inUrl = false;
          textBuf += ch;
          i++;
          continue;
        }
        if (URL_BODY_RE.test(ch)) {
          // Skip the URL body.
          i++;
          continue;
        }
        // CJK / non-URL characters end the URL immediately and are processed
        // as normal text instead of being swallowed.
        this.inUrl = false;
        continue;
      }

      // --- suppressed <think> / <plan> blocks -----------------------------
      if (this.thinkDepth > 0 || this.planDepth > 0) {
        const closeTag = this.thinkDepth > 0 ? '</think>' : '</plan>';
        const idx = remainder.toLowerCase().indexOf(closeTag);
        if (idx >= 0) {
          i += idx + closeTag.length;
          if (this.thinkDepth > 0) this.thinkDepth = Math.max(0, this.thinkDepth - 1);
          else this.planDepth = Math.max(0, this.planDepth - 1);
          continue;
        }
        const lower = remainder.toLowerCase();
        const partial = trailingTokenPrefix(lower, [closeTag]);
        if (!final) {
          this.raw = partial ? remainder.slice(remainder.length - partial.length) : '';
          finish();
          return;
        }
        this.raw = '';
        this.thinkDepth = 0;
        this.planDepth = 0;
        finish();
        return;
      }

      // --- suppressed DSML tool-call block --------------------------------
      if (this.dsmlMarker) {
        const idx = remainder.indexOf(this.dsmlMarker);
        if (idx >= 0) {
          i += idx + this.dsmlMarker.length;
          this.dsmlMarker = null;
          continue;
        }
        const lower = remainder.toLowerCase();
        const markerLower = this.dsmlMarker.toLowerCase();
        const partial = trailingTokenPrefix(lower, [markerLower]);
        if (!final) {
          this.raw = partial ? remainder.slice(remainder.length - partial.length) : '';
          finish();
          return;
        }
        this.raw = '';
        this.dsmlMarker = null;
        finish();
        return;
      }

      // --- fenced code block ----------------------------------------------
      if (this.inCodeFence) {
        const nl = raw.indexOf('\n', i);
        if (nl === -1) {
          if (!final) {
            this.raw = raw.slice(i);
            finish();
            return;
          }
          // Unclosed fence at the end of the stream: emit the notice once,
          // exit the fence and continue so the unterminated remainder is not
          // silently dropped.
          this.inCodeFence = false;
          if (!this.codeNoticeEmitted) {
            this.codeNoticeEmitted = true;
            emitNotice('code', this.codeBlockNotice);
          }
          const tail = raw.slice(i);
          if (isClosingFence(tail.trim(), this.fenceChar, this.fenceLen)) {
            i = raw.length;
            continue;
          }
          this.lineStart = false;
          continue;
        }
        const line = raw.slice(i, nl);
        i = nl + 1;
        this.lineStart = true;
        if (isClosingFence(line.trim(), this.fenceChar, this.fenceLen)) {
          this.inCodeFence = false;
          if (!this.codeNoticeEmitted) {
            this.codeNoticeEmitted = true;
            emitNotice('code', this.codeBlockNotice);
          }
        }
        continue;
      }

      // --- line-start Markdown constructs ---------------------------------
      if (this.lineStart) {
        let j = i;
        while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t')) j++;
        if (j >= raw.length) {
          if (!final) {
            this.raw = raw.slice(i);
            finish();
            return;
          }
          i = raw.length;
          continue;
        }
        const first = raw[j];

        // Table row (leading pipe): drop the whole line.
        if (first === '|') {
          const nl = raw.indexOf('\n', j);
          if (nl === -1) {
            if (!final) {
              this.raw = raw.slice(i);
              finish();
              return;
            }
            i = raw.length;
            continue;
          }
          i = nl + 1;
          this.lineStart = true;
          continue;
        }

        // Fenced code opener.
        if (first === '`' || first === '~') {
          let run = 0;
          while (j + run < raw.length && raw[j + run] === first) run++;
          if (run >= 3) {
            this.inCodeFence = true;
            this.fenceChar = first;
            this.fenceLen = run;
            i = j + run;
            this.lineStart = false;
            continue;
          }
        }

        // Heading: "## Title".
        if (first === '#') {
          let run = 0;
          while (j + run < raw.length && raw[j + run] === '#' && run < 6) run++;
          if (j + run >= raw.length && !final) {
            this.raw = raw.slice(i);
            finish();
            return;
          }
          if (j + run >= raw.length || raw[j + run] === ' ' || raw[j + run] === '\t') {
            i = j + run;
            while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
            this.lineStart = false;
            continue;
          }
        }

        // Blockquote: "> quote".
        if (first === '>') {
          i = j + 1;
          if (i < raw.length && raw[i] === ' ') i++;
          this.lineStart = false;
          continue;
        }

        // Unordered / ordered list markers.
        if ((first === '-' || first === '*' || first === '+') && j + 1 < raw.length) {
          if (raw[j + 1] === ' ' || raw[j + 1] === '\t') {
            i = j + 2;
            while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
            this.lineStart = false;
            continue;
          }
        } else if ((first === '-' || first === '*' || first === '+') && j + 1 >= raw.length) {
          if (!final) {
            this.raw = raw.slice(i);
            finish();
            return;
          }
        }
        if (/[0-9]/.test(first)) {
          let k = j;
          while (k < raw.length && /[0-9]/.test(raw[k]) && k - j < 4) k++;
          if (k >= raw.length) {
            if (!final) {
              this.raw = raw.slice(i);
              finish();
              return;
            }
          } else if ('.' === raw[k] || ')' === raw[k]) {
            if (k + 1 >= raw.length && !final) {
              this.raw = raw.slice(i);
              finish();
              return;
            }
            if (k + 1 < raw.length && (raw[k + 1] === ' ' || raw[k + 1] === '\t')) {
              i = k + 2;
              while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
              this.lineStart = false;
              continue;
            }
          }
        }

        // Not a line-level construct: fall through to inline processing.
        this.lineStart = false;
      }

      const ch = raw[i];

      const stepChar = (): number => {
        const cp = raw.codePointAt(i);
        if (cp === undefined) return 1;
        return cp > 0xffff ? 2 : 1;
      };

      // --- residual tags ---------------------------------------------------
      if (ch === '<') {
        const lower = remainder.toLowerCase();
        if (lower.startsWith('<think>')) {
          this.thinkDepth++;
          i += '<think>'.length;
          continue;
        }
        if (lower.startsWith('<plan>')) {
          this.planDepth++;
          i += '<plan>'.length;
          continue;
        }
        if (lower.startsWith('</think>')) {
          i += '</think>'.length;
          continue;
        }
        if (lower.startsWith('</plan>')) {
          i += '</plan>'.length;
          continue;
        }
        if (raw[i + 1] === '|' || raw[i + 1] === '｜') {
          const match = /^<[|｜][^<>]*?[|｜]>/.exec(remainder);
          if (match) {
            const tag = match[0];
            i += tag.length;
            if (/begin/i.test(tag)) {
              this.dsmlMarker = tag.replace(/begin/gi, 'end');
            }
            continue;
          }
          if (!final) {
            this.raw = raw.slice(i);
            finish();
            return;
          }
          i = raw.length;
          continue;
        }
        const htmlTag = /^<\/?[a-zA-Z][^>]*>/.exec(remainder);
        if (htmlTag) {
          i += htmlTag[0].length;
          continue;
        }
        if (isPartialSpecialTag(remainder)) {
          if (!final) {
            this.raw = raw.slice(i);
            finish();
            return;
          }
          i = raw.length;
          continue;
        }
        textBuf += '<';
        i++;
        continue;
      }

      // --- inline code / fences -------------------------------------------
      if (ch === '`') {
        let run = 0;
        while (i + run < raw.length && raw[i + run] === '`') run++;
        if (i + run >= raw.length && run < 3 && !final) {
          this.raw = raw.slice(i);
          finish();
          return;
        }
        if (run >= 3) {
          this.inCodeFence = true;
          this.fenceChar = '`';
          this.fenceLen = run;
          i += run;
          this.lineStart = false;
          continue;
        }
        const close = raw.indexOf('`', i + run);
        if (close === -1) {
          if (!final) {
            this.raw = raw.slice(i);
            finish();
            return;
          }
          // Unmatched inline backtick at the end of the stream: drop the
          // marker and keep scanning the rest instead of dropping it.
          i += run;
          continue;
        }
        i = close + 1;
        continue;
      }

      // --- URLs and Markdown links ----------------------------------------
      if (ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W') {
        const lower = remainder.toLowerCase();
        const matched = URL_PREFIXES.find((prefix) => lower.startsWith(prefix));
        if (matched) {
          this.urlPrefixHeld = false;
          i += matched.length;
          this.inUrl = true;
          continue;
        }
        if (!final && URL_PREFIXES.some((prefix) => prefix.startsWith(lower))) {
          // Hold a delta-ending URL prefix. A single trailing h/w is held for
          // one delta so ordinary prose is not stalled; longer specific
          // prefixes (https + ':' + '/' + '/') keep accumulating until the URL
          // is recognized or diverges.
          if (!this.urlPrefixHeld || lower.length >= 3) {
            this.urlPrefixHeld = true;
            this.raw = raw.slice(i);
            finish();
            return;
          }
        }
        this.urlPrefixHeld = false;
      }

      // Markdown image/link syntax: drop the brackets/marker and keep the
      // label; the URL itself is consumed by the URL state above. Literal
      // brackets such as `数组[0]` (no `](` link tail) are preserved.
      if (ch === '!' && raw[i + 1] === '[') {
        i += 2;
        continue;
      }
      if (ch === '[') {
        const closeBracket = raw.indexOf(']', i + 1);
        if (closeBracket !== -1) {
          if (raw[closeBracket + 1] === '(') {
            i++;
            continue;
          }
          textBuf += ch;
          i++;
          continue;
        }
        const remainderBracket = raw.slice(i + 1);
        if (
          !final &&
          !remainderBracket.includes('\n') &&
          remainderBracket.length <= LINK_HOLD_MAX_CHARS
        ) {
          this.raw = raw.slice(i);
          finish();
          return;
        }
        textBuf += ch;
        i++;
        continue;
      }
      if (ch === ']' && raw[i + 1] === '(') {
        i += 2;
        continue;
      }

      // --- emoji ------------------------------------------------------------
      const size = stepChar();
      const fullChar = raw.slice(i, i + size);
      if (EMOJI_RE.test(fullChar)) {
        i += size;
        continue;
      }

      // --- Markdown emphasis / misc markers --------------------------------
      if (ch === '~') {
        let run = 0;
        while (i + run < raw.length && raw[i + run] === '~') run++;
        if (run >= 3) {
          this.inCodeFence = true;
          this.fenceChar = '~';
          this.fenceLen = run;
          i += run;
          this.lineStart = false;
          continue;
        }
        i += run;
        continue;
      }
      if (ch === '*' || ch === '_') {
        let run = 0;
        while (i + run < raw.length && raw[i + run] === ch) run++;
        const beforeOpen = i > 0 ? raw[i - 1] : undefined;
        const afterOpen = raw[i + run];
        const openCandidate =
          !isAsciiAlnum(beforeOpen) && afterOpen !== undefined && !/\s/.test(afterOpen);
        if (openCandidate) {
          const closeIdx = findEmphasisClose(raw, i, run, ch);
          if (closeIdx !== -1) {
            // Drop both delimiter runs and rescan the emphasized content.
            raw = raw.slice(0, i) + raw.slice(i + run, closeIdx) + raw.slice(closeIdx + run);
            continue;
          }
          const remainderText = raw.slice(i);
          if (
            !final &&
            !remainderText.includes('\n') &&
            remainderText.length <= EMPHASIS_HOLD_MAX_CHARS
          ) {
            this.raw = remainderText;
            finish();
            return;
          }
        }
        textBuf += ch;
        i++;
        continue;
      }
      if (ch === '\n') {
        textBuf += '\n';
        i++;
        this.lineStart = true;
        continue;
      }

      textBuf += fullChar;
      i += size;
    }

    if (final) {
      this.raw = '';
      this.thinkDepth = 0;
      this.planDepth = 0;
      this.dsmlMarker = null;
      this.inUrl = false;
      this.inCodeFence = false;
    } else {
      this.raw = '';
    }
    finish();
  }
}

export function sanitizeForSpeech(
  text: string,
  options: SpeechSanitizeOptions = {},
): SpeechSanitizeResult {
  const sanitizer = new SpeechSanitizer(options);
  const parts = [...sanitizer.push(text), ...sanitizer.flush()];
  let spoken = '';
  const notices: Array<{ reason: SpeechNoticeReason; text: string }> = [];
  let truncated = false;
  let codeNotice = false;
  for (const part of parts) {
    if (part.type === 'text') {
      spoken += part.text;
    } else if (part.reason) {
      notices.push({ reason: part.reason, text: part.text });
      if (part.reason === 'truncated') truncated = true;
      if (part.reason === 'code') codeNotice = true;
    }
  }
  return { text: spoken, notices, truncated, codeBlockNoticeEmitted: codeNotice };
}
