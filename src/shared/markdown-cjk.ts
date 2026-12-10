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
 * A run of delimiter characters (`**`, `*`, `~~`, …) in the unprotected text.
 */
interface DelimiterRun {
  start: number;
  end: number;
  char: string;
  length: number;
}

/** CommonMark left-flanking: the run can open emphasis. */
function leftFlanking(before: string, after: string): boolean {
  if (isWhitespaceLike(after)) return false;
  return !isPunctuation(after) || isWhitespaceLike(before) || isPunctuation(before);
}

/** CommonMark right-flanking: the run can close emphasis. */
function rightFlanking(before: string, after: string): boolean {
  if (isWhitespaceLike(before)) return false;
  return !isPunctuation(before) || isWhitespaceLike(after) || isPunctuation(after);
}

function canOpen(text: string, run: DelimiterRun): boolean {
  return leftFlanking(charBefore(text, run.start), charAfter(text, run.end));
}

function canClose(text: string, run: DelimiterRun): boolean {
  return rightFlanking(charBefore(text, run.start), charAfter(text, run.end));
}

/**
 * Constructs that end the block a delimiter run lives in: a blank line, or a
 * line that starts a new block (ATX/setext heading, fence, blockquote, list
 * item, table row, thematic break). CommonMark resets its delimiter stack at
 * every one of them, so no emphasis can span them.
 */
const BLOCK_BOUNDARY =
  /\n[ \t]*(?:\n|#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|[>|]|[-*+][ \t]|\d{1,9}[.)][ \t]|={2,}|[-*_][ \t]*[-*_][ \t]*[-*_])/;

/** Runs that the emphasis rules can ever pair; `****`/`~~~` are rules or noise. */
function isDelimiterRun(run: DelimiterRun): boolean {
  return run.char === '*' ? run.length <= 3 : run.length === 2;
}

/** Every delimiter run outside code and links, in document order. */
function collectRuns(text: string, ranges: readonly Range[]): DelimiterRun[] {
  const runs: DelimiterRun[] = [];
  let rangeCursor = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== '*' && ch !== '~') {
      i++;
      continue;
    }
    while (rangeCursor < ranges.length && ranges[rangeCursor]![1] <= i) rangeCursor++;
    const insideProtected = rangeCursor < ranges.length && i >= ranges[rangeCursor]![0];
    let end = i;
    while (text[end] === ch) end++;
    const run: DelimiterRun = { start: i, end, char: ch, length: end - i };
    if (!insideProtected && !isEscaped(text, i) && isDelimiterRun(run)) runs.push(run);
    i = end;
  }
  return runs;
}

/**
 * Split the runs into the ones the renderer pairs by itself and the leftovers.
 *
 * This is CommonMark's "process emphasis" in miniature: a run that can close
 * consumes the nearest open run of the same marker and length, and the stack
 * is reset wherever the block ends (`BLOCK_BOUNDARY`). Everything a real
 * parser would have paired is therefore known to render correctly and must not
 * be touched — an earlier, context-free version of this module inserted a ZWSP
 * after a perfectly good closing marker (`℃**，` looks exactly like an opener
 * glued to punctuation) and shuffled the matching of the whole message.
 */
function splitRuns(text: string, runs: readonly DelimiterRun[]): DelimiterRun[] {
  const open: DelimiterRun[] = [];
  const leftovers: DelimiterRun[] = [];
  let prevEnd = 0;
  for (const run of runs) {
    // A block boundary between two runs means the parser opened a fresh
    // delimiter stack: an open run left over from the previous paragraph can
    // never be closed by this one. Pairing across it would credit a run the
    // renderer rejects as "already handled" — how `**“甲”**` followed by a
    // blank line and a later `**乙**` lost its repair entirely.
    if (BLOCK_BOUNDARY.test(text.slice(prevEnd, run.start))) {
      leftovers.push(...open);
      open.length = 0;
    }
    prevEnd = run.end;
    if (canClose(text, run)) {
      let match = -1;
      for (let i = open.length - 1; i >= 0; i--) {
        const candidate = open[i]!;
        if (candidate.char === run.char && candidate.length === run.length) {
          match = i;
          break;
        }
      }
      if (match !== -1) {
        open.splice(match, 1);
        continue;
      }
    }
    if (canOpen(text, run)) {
      open.push(run);
      continue;
    }
    leftovers.push(run);
  }
  // Runs still waiting for a closer were never completed either.
  leftovers.push(...open);
  return leftovers.sort((a, b) => a.start - b.start);
}

/**
 * Whether the two leftover runs plausibly belong together: something that
 * looks like emphasis content sits between them, on one line. Keeps the repair
 * away from decorative asterisks (`是 * 甲 * 还`) and from spanning a blank
 * line.
 */
function looksLikePair(text: string, opener: DelimiterRun, closer: DelimiterRun): boolean {
  const inner = text.slice(opener.end, closer.start);
  if (!inner.trim()) return false;
  if (/^\s|\s$/.test(inner)) return false;
  return !/\n[ \t]*\n/.test(inner);
}

/**
 * Insert zero-width spaces inside `*`/`**`/`***`/`~~` delimiter runs that
 * CommonMark refuses to parse as emphasis because the marker is wedged between
 * a letter and punctuation (`你的账户是**“一般账户”还是“临时账户”**`).
 *
 * A run only gets a ZWSP when the side it needs is actually blocked: an opener
 * that is not left-flanking gets one after itself, a closer that is not
 * right-flanking gets one before itself. U+200B is neither Unicode whitespace
 * nor punctuation, so that side becomes flanking again, and it is invisible in
 * the output. Markdown the renderer already formats is returned untouched, and
 * the transform is idempotent, so it can re-run on every streaming delta.
 *
 * Fenced code blocks, inline code spans and link destinations are left alone.
 */
export function fixCjkEmphasis(text: string): string {
  if (!text || (!text.includes('*') && !text.includes('~~'))) return text;

  const ranges = protectedRanges(text);
  const leftovers = splitRuns(text, collectRuns(text, ranges));
  if (leftovers.length < 2) return text;

  // Leftover runs of the same marker and length are the ones a tolerant
  // renderer would pair up; take them in order.
  const groups = new Map<string, DelimiterRun[]>();
  for (const run of leftovers) {
    const key = `${run.char}${run.length}`;
    const group = groups.get(key);
    if (group) group.push(run);
    else groups.set(key, [run]);
  }

  const insertions: number[] = [];
  for (const group of groups.values()) {
    for (let i = 0; i + 1 < group.length; i += 2) {
      const opener = group[i]!;
      const closer = group[i + 1]!;
      if (!looksLikePair(text, opener, closer)) continue;
      if (!canOpen(text, opener)) insertions.push(opener.end);
      if (!canClose(text, closer)) insertions.push(closer.start);
    }
  }
  if (insertions.length === 0) return text;

  insertions.sort((a, b) => a - b);
  const parts: string[] = [];
  let cursor = 0;
  for (const at of insertions) {
    if (at <= cursor) continue;
    parts.push(text.slice(cursor, at), ZWSP);
    cursor = at;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}
