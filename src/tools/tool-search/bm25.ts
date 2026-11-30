// ---------------------------------------------------------------------------
// Tool search engine — regex + name matching
// ---------------------------------------------------------------------------
//
// Signals (strongest first, all of them contribute to one score per entry):
//   1. Exact name match (case-insensitive)
//   2. Regex match — the model constructs a pattern targeting tool names it
//      already sees in the tool_search description
//   3. Substring match — query is a substring of the tool name or vice versa
//   4. Token overlap — every query token appears in the tool name
//   5. Description search — token match against name + description
//
// This is intentionally NOT semantic search. The model reads available tool
// names from the tool_search description and constructs a precise pattern
// to retrieve the right one.

const TOKEN_RE = /[A-Za-z0-9]+/g;

/** Max regex pattern length to prevent ReDoS. */
const MAX_REGEX_LENGTH = 200;

/** Regex execution timeout in ms. */
const REGEX_TIMEOUT_MS = 50;

/** A catalog entry for search. */
export interface CatalogEntry {
  name: string;
  label: string;
  description: string;
  category: string;
  /** Lower-case tokens from the tool name. */
  nameTokens: string[];
  /** Lower-case tokens from name + description. */
  tokens: string[];
}

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

/**
 * Tokenize text for indexing.
 *
 * Expands snake_case, dot.case, kebab-case, and colon:separated names
 * before extracting alphanumeric tokens.
 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const expanded = text
    .replace(/_/g, ' ')
    .replace(/\./g, ' ')
    .replace(/-/g, ' ')
    .replace(/:/g, ' ');
  const tokens: string[] = [];
  for (const m of expanded.matchAll(TOKEN_RE)) {
    const lower = m[0].toLowerCase();
    if (lower) tokens.push(lower);
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Catalog building
// ---------------------------------------------------------------------------

/**
 * Build a pre-tokenized catalog from raw tool metadata.
 */
export function buildCatalog(
  entries: {
    name: string;
    label: string;
    description: string;
    category: string;
    paramNames?: string;
  }[],
): CatalogEntry[] {
  return entries.map((e) => {
    const nameTokens = tokenize(e.name);
    const descText = [e.label, e.description];
    if (e.paramNames) descText.push(e.paramNames);
    const descTokens = tokenize(descText.join(' '));

    return {
      name: e.name,
      label: e.label,
      description: e.description,
      category: e.category,
      nameTokens,
      tokens: [...nameTokens, ...descTokens],
    };
  });
}

// ---------------------------------------------------------------------------
// Regex utilities
// ---------------------------------------------------------------------------

/**
 * Try to compile a query as a regex. Returns null if the pattern is invalid
 * or too long (ReDoS protection).
 */
function tryCompileRegex(query: string): RegExp | null {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > MAX_REGEX_LENGTH) return null;

  try {
    // Reject known-dangerous patterns
    if (/\(.*\(.*\(.*\(/.test(trimmed)) return null; // deep nesting
    if (/(\*\s*){3,}/.test(trimmed)) return null; // excessive quantifiers
    if (/(\+|\*)\s*(\+|\*)/.test(trimmed)) return null; // adjacent quantifiers

    const re = new RegExp(trimmed, 'i');
    // Test it compiles; don't execute yet
    return re;
  } catch {
    return null;
  }
}

/**
 * Safely test a regex against a string with a timeout guard.
 */
function safeRegexTest(re: RegExp, str: string): boolean {
  const start = Date.now();
  try {
    // Use a simple timeout via string length guard — if the pattern
    // is a simple tool-name regex it should complete instantly.
    if (str.length > 500) return false;
    const result = re.test(str);
    // If it took more than the timeout, consider it a non-match
    if (Date.now() - start > REGEX_TIMEOUT_MS) return false;
    return result;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------
//
// Each signal adds weight to a single score per catalog entry; entries are then
// ranked and sliced to `limit`. This is deliberately NOT first-hit-wins: a
// single exact or substring hit used to suppress the scored pool, so a
// tool_search with `limit` 5 answered with one candidate.
//
// Weights are tiered so a stronger name signal always outranks a weaker one,
// while the description-token overlap still orders entries inside a tier and
// fills the slots the name signals left over. A score of 0 means "nothing
// matched" — that floor is what keeps a nonsense query returning nothing
// instead of widening to the whole catalog.

/** Exact tool-name match (case-insensitive) — the literal name must win. */
const SCORE_EXACT_NAME = 1000;
/** Query compiled as a regex and tested against the tool name. */
const SCORE_REGEX_NAME = 500;
/** Query is a substring of the name, or the name is a substring of the query. */
const SCORE_SUBSTRING_NAME = 250;
/** Every query token appears among the tool-name tokens. */
const SCORE_TOKEN_NAME = 100;

/** Query-derived state shared by every scoreEntry call. */
interface PreparedQuery {
  /** Lower-cased, trimmed query — '' for a blank query. */
  text: string;
  /** Tokens of the raw query, in order, for the "all tokens in name" signal. */
  tokens: string[];
  /** The same tokens de-duplicated, for the description-overlap signal. */
  tokenSet: Set<string>;
  /** Compiled query, or null when it is not a usable regex. */
  regex: RegExp | null;
}

function prepareQuery(query: string): PreparedQuery {
  const tokens = tokenize(query);
  return {
    text: query.trim().toLowerCase(),
    tokens,
    tokenSet: new Set(tokens),
    regex: tryCompileRegex(query),
  };
}

/**
 * Score one catalog entry against a prepared query.
 *
 * The strongest matching name signal contributes one tier bonus; the
 * name + description token overlap is always added on top, so it breaks ties
 * within a tier and lets description-only matches fill the remaining slots.
 */
function scoreEntry(entry: CatalogEntry, q: PreparedQuery): number {
  const name = entry.name.toLowerCase();
  let score = 0;

  if (q.text && name === q.text) {
    score += SCORE_EXACT_NAME;
  } else if (q.regex && safeRegexTest(q.regex, entry.name)) {
    score += SCORE_REGEX_NAME;
  } else if (q.text && (name.includes(q.text) || q.text.includes(name))) {
    score += SCORE_SUBSTRING_NAME;
  } else if (q.tokens.length > 0 && q.tokens.every((t) => entry.nameTokens.includes(t))) {
    score += SCORE_TOKEN_NAME;
  }

  if (q.tokenSet.size > 0) {
    const docSet = new Set(entry.tokens);
    let overlap = 0;
    for (const token of q.tokenSet) {
      if (docSet.has(token)) overlap++;
    }
    score += overlap;
  }

  return score;
}

/** Locale-independent name order, so ranking never depends on the host locale. */
function compareNames(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Search a catalog for entries matching the given query.
 *
 * Every signal (exact name, regex, substring, name tokens, name+description
 * tokens) scores each entry; the scored union is then ranked by score and
 * sliced to ``limit``. An exact name hit keeps a dominant bonus and still
 * ranks first, but it no longer hides the weaker matches that fill the
 * remaining slots.
 *
 * Ordering is total and deterministic: score descending, then name ascending.
 * A query that matches nothing on any signal returns ``[]``.
 *
 * @returns Top-scoring entries, up to ``limit``.
 */
export function searchCatalog(
  catalog: CatalogEntry[],
  query: string,
  limit: number,
): CatalogEntry[] {
  if (!catalog.length || limit <= 0) return [];

  const prepared = prepareQuery(query);
  const scored: Array<{ entry: CatalogEntry; score: number }> = [];
  for (const entry of catalog) {
    const score = scoreEntry(entry, prepared);
    // Score floor: a zero score means no signal matched at all.
    if (score > 0) scored.push({ entry, score });
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return compareNames(a.entry.name, b.entry.name);
  });

  return scored.slice(0, limit).map((s) => s.entry);
}
