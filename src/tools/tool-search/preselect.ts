// ---------------------------------------------------------------------------
// Judge-assisted tool preselection for the deferred catalog
// ---------------------------------------------------------------------------
//
// Measured problem: the model spent a full turn on `tool_search` to discover
// deferred tools (127 calls in 25 sessions, 56% of them wasted — 40 zero-hit,
// 28 for tools that were already unlocked, 3 malformed). The gateway already
// holds the deferred catalog and the current message, so it can hand the model
// a shortlist instead of letting it search blind.
//
// Two stages, deliberately different in kind:
//   1. Recall — `searchCatalog` (BM25) over the deferred candidates. It is
//      deterministic, free and returns up to PRESELECT_RECALL_LIMIT entries.
//   2. Precision — the judge, one noul per recalled candidate: "is this tool
//      unrelated to the user request?". The question is INVERTED on purpose
//      (asking for the unrelated one makes "no" the cheap majority answer) and
//      it is never a single batched OR: every tool gets its own answer, so a
//      doubt about one cannot suppress another. A tool is dropped only at
//      P(unrelated) >= 0.9 — any doubt keeps it.
//
// Strict fallbacks (the pre-feature behavior is the floor everywhere):
//   judge absent / point mode 'off' → BM25 order
//   shadow / timeout / error / gray / aborted / parse-rejected → BM25 order
// The caller never sees a throw: `preselectTools` resolves with a result.
//
// Nothing here unlocks or removes a tool. The result is rendered as a hint
// inside the tool_search description (formatPreselectSuggestion) and the
// assembly path intersects it with the real deferred catalog, so a name the
// model cannot reach never appears in the hint.

import type { JudgeEngine } from '../../judge/engine.js';
import {
  defineDecision,
  noul,
  type DecisionOutcome,
  type DecisionSpec,
  type Verdict,
} from '../../judge/types.js';
import { buildCatalog, searchCatalog, type CatalogEntry } from './bm25.js';
import { isDeferrable } from './classifier.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Decision point id for the preselection questions (opt-in: default mode `off`). */
export const TOOL_PRESELECT_POINT_ID = 'tool.preselect';

/** Hard cap on the shortlist handed to the model. */
export const MAX_PRESELECTED_TOOLS = 8;

/** How many BM25 candidates the judge is asked about (precision over recall). */
export const PRESELECT_RECALL_LIMIT = 12;

/**
 * P(unrelated) at or above which a candidate is dropped from the shortlist.
 * Mirrors skills.disclosure's drop floor (P(drop) >= 0.9): the judge may only
 * remove a tool it is sure about, and the calibrated gray band keeps the rest.
 */
export const UNRELATED_DROP_PROBABILITY = 0.9;

/** Message prefix of the rendered hint (kept in one place for tests). */
export const PRESELECT_SUGGESTION_PREFIX =
  'For this request, these deferred tools are most likely relevant';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The metadata preselection needs from a tool (satisfied by AgentTool). */
export interface PreselectTool {
  name: string;
  label?: string;
  description?: string;
  parameters?: unknown;
}

/** One candidate with its answer key ("t1".."tN"). */
export interface PreselectCandidate {
  name: string;
  key: string;
}

export interface PreselectState {
  /** First 300 chars of the message. */
  messageExcerpt: string;
  candidates: PreselectCandidate[];
}

export interface PreselectToolsInput {
  /** Judge engine; absent means "no judge configured" → BM25 order. */
  engine?: JudgeEngine;
  /** Deferred-candidate superset (the assembly path intersects the result). */
  tools: readonly PreselectTool[];
  /** The user message this turn is answering. */
  message: string;
  sessionId?: string;
  /** Optional caller abort; the engine additionally bounds each call by judge.timeoutMs. */
  signal?: AbortSignal;
}

export interface PreselectResult {
  /** Kept tool names in BM25 rank order, at most MAX_PRESELECTED_TOOLS. */
  names: string[];
  /** True when a judge call was made (shadow or active — a ledger line exists). */
  asked: boolean;
  /**
   * Set when `names` is the pure BM25 order rather than a judged subset:
   * 'no-candidates' | 'no-judge' | 'mode-off' | 'aborted' | 'judge-error' | a
   * Verdict fallback reason ('unavailable', 'gray-zone', ...).
   */
  fallbackReason?: string;
}

// ---------------------------------------------------------------------------
// Recall (BM25)
// ---------------------------------------------------------------------------

/** Comma-free parameter names, so descriptions can be searched by argument. */
function paramNamesOf(parameters: unknown): string {
  try {
    const props = (parameters as { properties?: unknown } | undefined)?.properties;
    if (!props || typeof props !== 'object') return '';
    return Object.keys(props as Record<string, unknown>).join(' ');
  } catch {
    return '';
  }
}

/** Build the BM25 catalog for a tool list (name + label + description + params). */
export function preselectCatalog(tools: readonly PreselectTool[]): CatalogEntry[] {
  return buildCatalog(
    tools.map((t) => ({
      name: t.name,
      label: t.label ?? t.name,
      description: t.description ?? '',
      category: '',
      paramNames: paramNamesOf(t.parameters),
    })),
  );
}

/**
 * Recall step: the message text against the deferred candidates.
 *
 * Non-deferrable names (core tools, bridge names) are dropped first — they are
 * already in the model's tool list, so suggesting one would be exactly the
 * wasted turn this feature removes.
 *
 * A message that matches nothing on any BM25 signal returns `[]` — that floor
 * is what turns a nonsense message into "no suggestion block" instead of a
 * random tool list.
 */
export function preselectCandidates(
  tools: readonly PreselectTool[],
  message: string,
  limit: number = PRESELECT_RECALL_LIMIT,
): CatalogEntry[] {
  if (tools.length === 0 || limit <= 0) return [];
  const deferred = tools.filter((t) => isDeferrable(t.name));
  if (deferred.length === 0) return [];
  return searchCatalog(preselectCatalog(deferred), message, limit);
}

// ---------------------------------------------------------------------------
// Precision (judge)
// ---------------------------------------------------------------------------

/** Candidate keys are positional: t1..tN over the BM25 rank order. */
export function preselectCandidateKeys(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `t${i + 1}`);
}

const isUnrelated = (name: string): string => `is tool ${name} unrelated to the user request?`;

/**
 * Policy: drop only what the judge is sure is unrelated.
 * Gray never reaches this function (the engine escalates gray to fallback).
 */
function toolPreselectPolicy(
  answers: Record<string, unknown>,
  ctx: { input: { state: unknown } },
): DecisionOutcome {
  const state = (ctx.input.state ?? {}) as Partial<PreselectState>;
  const candidates = Array.isArray(state.candidates) ? state.candidates : [];
  const unrelated = new Set<string>();
  for (const candidate of candidates) {
    const entry = candidate as PreselectCandidate;
    const answer = answers[String(entry?.key ?? '')] as
      { type?: string; probability?: number } | undefined;
    if (
      answer?.type === 'noul' &&
      typeof answer.probability === 'number' &&
      answer.probability >= UNRELATED_DROP_PROBABILITY
    ) {
      unrelated.add(String(entry.name));
    }
  }
  if (unrelated.size === 0) return { action: 'keep-all' };
  return {
    action: 'keep',
    ids: candidates
      .map((c) => String((c as PreselectCandidate)?.name ?? ''))
      .filter((name) => name.length > 0 && !unrelated.has(name)),
  };
}

const TOOL_PRESELECT_FALLBACK: DecisionOutcome = { action: 'keep-all' };

/** Per-call spec: one noul per recalled candidate, keyed by rank position. */
export function createToolPreselectSpec(candidates: PreselectCandidate[]): DecisionSpec {
  const questions: Record<string, DecisionSpec['questions'][string]> = {};
  for (const candidate of candidates) {
    questions[candidate.key] = noul(isUnrelated(candidate.name));
  }
  return defineDecision({
    id: TOOL_PRESELECT_POINT_ID,
    version: 1,
    questions,
    buildState: (raw: unknown): PreselectState => {
      // engine.decide passes the whole DecisionInput — unwrap `state`.
      const call = raw as { state?: unknown } | undefined;
      const input = ((call && typeof call === 'object' && 'state' in call ? call.state : raw) ??
        {}) as Partial<PreselectState>;
      return {
        messageExcerpt:
          typeof input.messageExcerpt === 'string' ? input.messageExcerpt.slice(0, 300) : '',
        candidates: (Array.isArray(input.candidates) ? input.candidates : []).map((c) => ({
          name: String((c as PreselectCandidate)?.name ?? ''),
          key: String((c as PreselectCandidate)?.key ?? ''),
        })),
      };
    },
    policy: toolPreselectPolicy as DecisionSpec['policy'],
    fallback: TOOL_PRESELECT_FALLBACK,
  });
}

/** Canonical registered instance (one-question template; hooks build per-call specs). */
export const toolPreselectSpec: DecisionSpec = createToolPreselectSpec([
  { name: 'template', key: 't1' },
]);

// ---------------------------------------------------------------------------
// Shortlist
// ---------------------------------------------------------------------------

/**
 * Judge-assisted shortlist for one message.
 *
 * Never rejects and never blocks longer than one judge point timeout: every
 * failure path returns the BM25 order, which is exactly what a gateway without
 * this feature would rank.
 */
export async function preselectTools(input: PreselectToolsInput): Promise<PreselectResult> {
  const recalled = preselectCandidates(input.tools, input.message);
  if (recalled.length === 0) {
    return { names: [], asked: false, fallbackReason: 'no-candidates' };
  }
  const bm25Names = recalled.slice(0, MAX_PRESELECTED_TOOLS).map((entry) => entry.name);

  const engine = input.engine;
  if (!engine) return { names: bm25Names, asked: false, fallbackReason: 'no-judge' };
  if (engine.modeFor(TOOL_PRESELECT_POINT_ID) === 'off') {
    return { names: bm25Names, asked: false, fallbackReason: 'mode-off' };
  }
  if (input.signal?.aborted) {
    return { names: bm25Names, asked: false, fallbackReason: 'aborted' };
  }

  const keys = preselectCandidateKeys(recalled.length);
  const candidates: PreselectCandidate[] = recalled.map((entry, index) => ({
    name: entry.name,
    key: keys[index]!,
  }));

  let verdict: Verdict;
  try {
    verdict = await engine.decideMany(
      createToolPreselectSpec(candidates),
      {
        state: { messageExcerpt: input.message.slice(0, 300), candidates },
        sessionId: input.sessionId,
      },
      input.signal,
    );
  } catch {
    // decide() documents "never rejects"; this is belt and braces so a turn
    // never inherits a judge failure.
    return { names: bm25Names, asked: true, fallbackReason: 'judge-error' };
  }

  if (verdict.source !== 'judge' || verdict.mode !== 'active') {
    return {
      names: bm25Names,
      asked: true,
      fallbackReason: verdict.fallbackReason ?? `mode-${verdict.mode}`,
    };
  }

  // `keep` carries the surviving ids; `keep-all` means "no candidate was ruled
  // out". Either way the answer is re-ordered by BM25 rank, never by judge key.
  const kept = verdict.outcome.action === 'keep' ? new Set(verdict.outcome.ids) : undefined;
  const names = kept ? bm25Names.filter((name) => kept.has(name)) : bm25Names;
  return { names, asked: true };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * The hint prepended to the tool_search description, or `undefined` when there
 * is nothing to suggest (no shortlist → the description stays byte-identical).
 */
export function formatPreselectSuggestion(names: readonly string[]): string | undefined {
  if (names.length === 0) return undefined;
  const list = names.map((name) => `\`${name}\``).join(', ');
  return `${PRESELECT_SUGGESTION_PREFIX}: ${list} (call tool_describe(name=...) for the schema).`;
}
