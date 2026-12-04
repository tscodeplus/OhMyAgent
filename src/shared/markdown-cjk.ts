/**
 * CJK-friendly emphasis normalization for CommonMark / GFM renderers.
 *
 * The CommonMark "flanking" rules refuse to treat `*`-delimiters as emphasis
 * when they sit between a letter and a punctuation character:
 *
 *   你的账户是**“一般账户”还是“临时账户”**？
 *
 * The opening `**` is followed by `“` (punctuation) while the character before
 * it is a letter, so it cannot open; the closing `**` is preceded by `”` and
 * followed by `还`, so it cannot close. Both markers leak into the rendered
 * text as literal asterisks. Latin prose hides this because an emphasis run is
 * normally surrounded by whitespace, which satisfies the rules.
 *
 * Zero-width spaces fix it: U+200B is neither Unicode whitespace nor
 * punctuation, so a ZWSP just inside a delimiter run makes that run flanking
 * again, and it is invisible in the rendered output. A delimiter only gets the
 * ZWSP when it is actually stuck between a letter and punctuation, so markdown
 * that already parses is passed through untouched (and the transform is
 * idempotent: an inserted ZWSP makes the adjacency non-punctuation).
 *
 * Fenced code blocks, inline code spans and link destinations are left alone.
 *
 * Mirrored for the WebUI bundle at ui/src/utils/markdownCjk.ts (ui/ is a
 * separate package); tests/ui/markdown-cjk.test.ts pins the two copies
 * together.
 */

/** U+200B — invisible, but neither Unicode whitespace nor punctuation. */
const ZWSP = '\u200B';

/** ASCII punctuation, per the CommonMark definition. */
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;

/** Unicode general categories Pc, Pd, Pe, Pf, Pi, Po, Ps — again CommonMark's set. */
const UNICODE_PUNCTUATION = /\p{P}/u;

/** Unicode whitespace (Zs plus the control characters CommonMark counts). */
const WHITESPACE = /[\p{Zs}\t\n\r\f\v]/u;

/** A half-open [start, end) byte range that must not be rewritten. */
type Range = readonly [start: number, end: number];

function isPunctuation(ch: string): boolean {
  if (!ch) return false;
  return ASCII_PUNCTUATION.test(ch) || UNICODE_PUNCTUATION.test(ch);
}

/** String boundaries behave like whitespace, which is what the rules expect. */
function isWhitespaceLike(ch: string): boolean {
  if (!ch) return true;
  return WHITESPACE.test(ch);
}

/** The code point ending at `index` (empty at the start of the string). */
function charBefore(src: string, index: number): string {
  if (index <= 0) return '';
  const low = src.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) return src.slice(index - 2, index);
  return src[index - 1] ?? '';
}

/** The code point starting at `index` (empty at the end of the string). */
function charAfter(src: string, index: number): string {
  if (index >= src.length) return '';
  const cp = src.codePointAt(index);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

/** True when the character at `index` is backslash-escaped (`\*`). */
function isEscaped(src: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && src[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

/**
 * Append the ranges of inline code spans and link destinations found in
 * `src[start, limit)`. Both terminate at the closest matching delimiter, so
 * searching inside one fence-free segment is enough.
 */
function inlineRanges(src: string, start: number, limit: number, out: Range[]): void {
  let i = start;
  while (i < limit) {
    const ch = src[i];
    if (ch === '`') {
      let openEnd = i;
      while (openEnd < limit && src[openEnd] === '`') openEnd++;
      const ticks = src.slice(i, openEnd);
      const close = src.indexOf(ticks, openEnd);
      if (close === -1 || close + ticks.length > limit) {
        i = openEnd;
        continue;
      }
      out.push([i, close + ticks.length]);
      i = close + ticks.length;
      continue;
    }
    if (ch === ']' && src[i + 1] === '(') {
      const close = src.indexOf(')', i + 2);
      if (close !== -1 && close < limit) {
        out.push([i + 2, close]);
        i = close + 1;
        continue;
      }
    }
    i++;
  }
}

/**
 * Ranges whose content must survive verbatim: fenced code blocks, inline code
 * spans and link destinations. Emphasis markers inside them are literal text,
 * and inserting a ZWSP would corrupt code or URLs.
 */
function protectedRanges(src: string): Range[] {
  // Fenced code blocks — a fence line opens a block that runs to the next line
  // starting with the same fence character, or to the end of the text.
  const fences: Range[] = [];
  let fenceChar: string | null = null;
  let fenceStart = 0;
  let offset = 0;
  for (const line of src.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1;
    if (fenceChar) {
      if (line.trimStart().startsWith(fenceChar.repeat(3))) {
        fences.push([fenceStart, lineStart]);
        fenceChar = null;
      }
      continue;
    }
    const fence = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      fenceChar = fence[1]![0]!;
      fenceStart = lineStart;
    }
  }
  if (fenceChar) fences.push([fenceStart, src.length]);

  // Inline constructs are collected between the fences, so the result comes out
  // sorted and the callers can walk it with a single cursor.
  const ranges: Range[] = [];
  let cursor = 0;
  for (const [start, end] of fences) {
    inlineRanges(src, cursor, start, ranges);
    ranges.push([start, end]);
    cursor = end;
  }
  inlineRanges(src, cursor, src.length, ranges);
  return ranges;
}

/**
 * Insert zero-width spaces inside `*`/`**`/`***`/`~~` delimiter runs that
 * CommonMark would otherwise refuse to parse as emphasis because the marker is
 * wedged between a letter and punctuation.
 *
 * Returns the input unchanged (the same string instance) when nothing needed
 * fixing, so callers can re-run it on every streaming delta cheaply.
 */
export function fixCjkEmphasis(text: string): string {
  if (!text || (!text.includes('*') && !text.includes('~~'))) return text;

  const ranges = protectedRanges(text);
  const parts: string[] = [];
  let cursor = 0;
  let rangeStart = 0;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch !== '*' && ch !== '~') {
      i++;
      continue;
    }

    let runEnd = i;
    while (text[runEnd] === ch) runEnd++;
    const runLength = runEnd - i;

    while (rangeStart < ranges.length && ranges[rangeStart]![1] <= i) rangeStart++;
    const insideProtected = rangeStart < ranges.length && i >= ranges[rangeStart]![0];

    // `*` runs of 1–3 are emphasis/strong/strong-emphasis; `~~` is GFM
    // strikethrough. Longer runs are thematic breaks or stray markers.
    const isEmphasisRun = ch === '*' && runLength <= 3;
    const isStrikeRun = ch === '~' && runLength === 2;
    if (!insideProtected && !isEscaped(text, i) && (isEmphasisRun || isStrikeRun)) {
      const before = charBefore(text, i);
      const after = charAfter(text, runEnd);
      // Opener glued to punctuation that follows it: the marker can never open.
      if (isPunctuation(after) && !isWhitespaceLike(before) && !isPunctuation(before)) {
        parts.push(text.slice(cursor, runEnd), ZWSP);
        cursor = runEnd;
      } else if (isPunctuation(before) && !isWhitespaceLike(after) && !isPunctuation(after)) {
        // Closer glued to punctuation that precedes it: never a valid closer.
        // Mutually exclusive with the branch above, which requires a
        // non-punctuation character before the run.
        parts.push(text.slice(cursor, i), ZWSP);
        cursor = i;
      }
    }

    i = runEnd;
  }

  if (cursor === 0) return text;
  parts.push(text.slice(cursor));
  return parts.join('');
}
