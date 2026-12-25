/**
 * Incremental clause splitter for streaming TTS.
 *
 * Segments at sentence/clause punctuation or at a configurable max length
 * (8–16 chars), and holds back trailing prefixes of tags / code fences so a
 * token split across deltas is never cut in half.
 */

export interface ClauseSplitterOptions {
  /** Maximum clause length before forcing a cut. Defaults to 14 (within 8–16). */
  maxChars?: number;
  /**
   * Maximum length of the FIRST clause (within 4–maxChars); defaults to
   * `maxChars`. A shorter first clause gets the first TTS request out earlier
   * (the local MeloTTS first-audio cost scales with clause length).
   */
  firstMaxChars?: number;
  /** Optional minimum length before punctuation splits; defaults to 1. */
  minChars?: number;
  /** Prefixes whose partial trailing suffix must be held back (defaults to tag/fence openers). */
  holdPrefixes?: readonly string[];
}

export const DEFAULT_CLAUSE_MAX_CHARS = 14;

const DEFAULT_HOLD_PREFIXES: readonly string[] = [
  '<think>',
  '</think>',
  '<plan>',
  '</plan>',
  '<|',
  '<｜',
  '```',
  '~~~',
  '<dsml',
  '</dsml',
];

const CLAUSE_SEPARATORS = new Set(['，', '。', '！', '？', '；', ',', '.', '!', '?', ';', '\n']);

/**
 * Longest trailing suffix of `text` that is a proper prefix of one of `tokens`.
 * Mirrors EventBridge.trailingTagPrefix: `"…</pl"` is held until the rest of
 * `</plan>` arrives in a later delta.
 */
export function trailingTokenPrefix(text: string, tokens: readonly string[]): string {
  if (!text) return '';
  const maxTokenLen = tokens.reduce((max, token) => Math.max(max, token.length), 0);
  const max = Math.min(text.length, maxTokenLen - 1);
  for (let len = max; len > 0; len--) {
    const suffix = text.slice(-len);
    if (tokens.some((token) => token.length > len && token.startsWith(suffix))) return suffix;
  }
  return '';
}

export class ClauseSplitter {
  private readonly maxChars: number;
  private readonly firstMaxChars: number;
  private readonly minChars: number;
  private readonly holdPrefixes: readonly string[];
  private buffer = '';
  private emitted = 0;

  constructor(options: ClauseSplitterOptions = {}) {
    this.maxChars = Math.max(8, Math.min(16, options.maxChars ?? DEFAULT_CLAUSE_MAX_CHARS));
    this.firstMaxChars =
      options.firstMaxChars === undefined
        ? this.maxChars
        : Math.max(4, Math.min(this.maxChars, options.firstMaxChars));
    this.minChars = Math.max(1, options.minChars ?? 1);
    this.holdPrefixes = options.holdPrefixes ?? DEFAULT_HOLD_PREFIXES;
  }

  /** Clause-length limit for the next forced cut (shorter while nothing is emitted yet). */
  private limit(): number {
    return this.emitted === 0 ? this.firstMaxChars : this.maxChars;
  }

  push(text: string): string[] {
    if (!text) return [];
    this.buffer += text;

    const held = trailingTokenPrefix(this.buffer, this.holdPrefixes);
    const safe = held ? this.buffer.slice(0, -held.length) : this.buffer;
    this.buffer = held;

    const clauses = this.extractClauses(safe);
    return clauses;
  }

  flush(): string[] {
    const held = trailingTokenPrefix(this.buffer, this.holdPrefixes);
    const text = held ? this.buffer.slice(0, -held.length) : this.buffer;
    this.buffer = '';
    const trimmed = text.trim();
    if (!trimmed) return [];
    // Guarantee the max-length bound even for an unpunctuated tail.
    const out: string[] = [];
    let rest = trimmed;
    let lim = this.limit();
    while (rest.length > lim) {
      const piece = rest.slice(0, lim).trim();
      if (piece) {
        out.push(piece);
        this.emitted += 1;
      }
      rest = rest.slice(lim);
      lim = this.limit();
    }
    const last = rest.trim();
    if (last) {
      out.push(last);
      this.emitted += 1;
    }
    return out;
  }

  reset(): void {
    this.buffer = '';
    this.emitted = 0;
  }

  get pending(): string {
    return this.buffer;
  }

  private extractClauses(safe: string): string[] {
    const out: string[] = [];
    let current = '';

    const emit = (raw: string): void => {
      const clause = raw.trim();
      if (!clause) return;
      out.push(clause);
      this.emitted += 1;
    };

    for (let i = 0; i < safe.length; i++) {
      const ch = safe[i];
      current += ch;

      if (CLAUSE_SEPARATORS.has(ch)) {
        const clause = current.trim();
        if (clause.length >= this.minChars) {
          // Attach consecutive punctuation to the previous clause instead of
          // emitting a bare "!?" fragment.
          if (/^[，。！？；,.!?;\n]+$/.test(clause) && out.length > 0) {
            out[out.length - 1] += ch === '\n' ? '' : ch;
          } else {
            emit(clause);
          }
          current = '';
        }
        continue;
      }

      const lim = this.limit();
      while (current.length >= lim) {
        const cut = current.slice(0, lim).trim();
        if (cut) emit(cut);
        current = current.slice(lim);
        if (!current.trim()) {
          current = '';
          break;
        }
      }
    }

    this.buffer = current + this.buffer;
    return out;
  }
}
