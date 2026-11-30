/**
 * Decision point `memory.inject` (action #2): judged exclusion of recalled
 * memories the current turn cannot use.
 *
 * Scope is deliberately the narrow one. The gate this point feeds
 * (`src/agent/injection-judge.ts`) can only REMOVE candidates from the ranked
 * set `context-transform` already built: the injected block is a subset of what
 * rank fusion produced, in the same order. That asymmetry is the design, not a
 * limitation — a judge that decides the whole set (the retired 163-call
 * experiment) changed behaviour in 8.6% of calls at ~2.2 s mean latency, while
 * rank fusion is right about the common case and its documented blind spot is
 * "topically similar but irrelevant to this turn". A wrong inclusion costs
 * tokens; a wrong exclusion costs the answer.
 *
 * One `noul` per candidate, with INVERTED polarity: "is this remembered item
 * unrelated to the current request?" → P(unrelated). Asking the positive
 * question ("is this useful?") would put every uncertain answer on the
 * exclusion side (gray → below the inclusion threshold → drop), which is the
 * one failure mode this point must not have. Inverted, gray, timeout and error
 * all read as "keep", so the fallback is simply today's behaviour.
 *
 * Policy: exclude at P(unrelated) >= {@link MEMORY_INJECT_EXCLUDE_PROBABILITY}
 * (0.9 — outside the default gray band [0.25, 0.75], so only a confident answer
 * acts). Fallback: `keep-all`, byte-equal to the pre-judge path.
 *
 * The envelope rules (never judge pool `current`, never drop more than half of
 * the judged candidates, hard time budget) live in the gate, not here: they are
 * structural guarantees about the block, and they have to hold even when a
 * caller supplies its own classifier.
 */

import { defineDecision, noul, type DecisionOutcome, type DecisionSpec } from '../types.js';
import type { JudgeEngine } from '../engine.js';
import { currentJudgeEngine } from '../engine-lookup.js';

export const MEMORY_INJECT_POINT_ID = 'memory.inject';

/** Exclude a candidate at P(unrelated) >= this. */
export const MEMORY_INJECT_EXCLUDE_PROBABILITY = 0.9;

/** Turn text kept in the judge state (state minimization, mirrors `context.compact`). */
export const MEMORY_INJECT_REQUEST_MAX = 400;

/**
 * Candidate digest cap. Memories may hold up to `recall.maxCharsPerMemory`
 * (800 by default) characters; the question is "same subject or not", which the
 * head of the text answers, and five 800-char candidates would spend the call's
 * budget on material the judge does not need.
 */
export const MEMORY_INJECT_DIGEST_MAX = 300;

/**
 * Candidates judged per build. Mirrors the memory lane's own item cap
 * (`selectMemoryEntries`: at most 5), so this is a bound on the judge call
 * rather than a second policy.
 */
export const MEMORY_INJECT_MAX_CANDIDATES = 5;

export interface MemoryInjectCandidate {
  /** Answer key for this candidate ("m1".."mN"). */
  key: string;
  /** Memory digest (state keeps at most MEMORY_INJECT_DIGEST_MAX chars). */
  text: string;
}

export interface MemoryInjectState {
  /** The turn's own text — what "relevant to" is measured against. */
  request: string;
  candidates: MemoryInjectCandidate[];
}

const MEMORY_INJECT_QUESTION = noul('is this remembered item unrelated to the current request?', {
  true: 'it is about another topic, an earlier finished task, or a stale fact the request cannot use',
  false:
    'it bears on the request — the same subject, a standing preference that applies, or context the answer would use',
});

/**
 * Policy: keep everything except the candidates the judge called unrelated.
 * Answer keys are positional, so a missing answer simply leaves that candidate
 * in — anything else would turn a partial verdict into an exclusion.
 */
function memoryInjectPolicy(
  answers: Record<string, unknown>,
  ctx: { input: { state: unknown } },
): DecisionOutcome {
  const state = (ctx.input.state ?? {}) as Partial<MemoryInjectState>;
  const candidates = Array.isArray(state.candidates) ? state.candidates : [];
  const kept: string[] = [];
  let excluded = 0;
  for (const candidate of candidates) {
    const key = String(candidate?.key ?? '');
    const answer = answers[key] as { type?: string; probability?: number } | undefined;
    const unrelated =
      answer?.type === 'noul' &&
      typeof answer.probability === 'number' &&
      answer.probability >= MEMORY_INJECT_EXCLUDE_PROBABILITY;
    if (unrelated) excluded += 1;
    else kept.push(key);
  }
  if (excluded === 0) return { action: 'keep-all' };
  return { action: 'keep', ids: kept };
}

/** Fallback: keep every candidate — the pre-judge path, exactly. */
const MEMORY_INJECT_FALLBACK: DecisionOutcome = { action: 'keep-all' };

/** Answer keys are positional: m1..mN over the candidate order. */
export function memoryInjectKeys(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `m${i + 1}`);
}

/** Per-call spec: one noul per candidate keyed "m1".."mN", shared turn text. */
export function createMemoryInjectSpec(candidates: Array<{ key: string }>): DecisionSpec {
  const questions: Record<string, typeof MEMORY_INJECT_QUESTION> = {};
  for (const candidate of candidates) questions[candidate.key] = MEMORY_INJECT_QUESTION;
  return defineDecision({
    id: MEMORY_INJECT_POINT_ID,
    version: 1,
    questions,
    buildState: (raw: unknown): MemoryInjectState => {
      // engine.decide passes the whole DecisionInput — unwrap `state`.
      const call = raw as { state?: unknown } | undefined;
      const input = ((call && typeof call === 'object' && 'state' in call ? call.state : raw) ??
        {}) as Partial<MemoryInjectState>;
      return {
        request:
          typeof input.request === 'string'
            ? input.request.slice(0, MEMORY_INJECT_REQUEST_MAX)
            : '',
        candidates: (Array.isArray(input.candidates) ? input.candidates : []).map((c) => ({
          key: String(c?.key ?? ''),
          text: String(c?.text ?? '').slice(0, MEMORY_INJECT_DIGEST_MAX),
        })),
      };
    },
    policy: memoryInjectPolicy as DecisionSpec['policy'],
    fallback: MEMORY_INJECT_FALLBACK,
  });
}

/** Canonical registered instance (one-candidate template; hooks create per-call specs). */
export const memoryInjectSpec: DecisionSpec = createMemoryInjectSpec([{ key: 'm1' }]);

export interface JudgeMemoryInjectionResult {
  /** True when a judge call was made (shadow included — that is the audit line). */
  asked: boolean;
  /**
   * Candidate ids the judge excludes. Empty in every other case — mode off, no
   * engine, shadow, gray, timeout, outage — which is why the caller can read it
   * as "these and only these are confidently unrelated".
   */
  excludeIds: readonly string[];
}

export interface JudgeMemoryInjectionInput {
  /** The turn's user text. */
  request: string;
  /**
   * Candidates in rank order, best first, already reduced to (id, digest) and
   * already bounded by the caller's gate (at most MEMORY_INJECT_MAX_CANDIDATES).
   */
  candidates: ReadonlyArray<{ id: string; digest: string }>;
  /** The gate's budget signal — aborting it ends the judge call. */
  signal?: AbortSignal;
  /** Engine getter (live, hot-reload aware); falls back to the process-wide one. */
  judgeGet?: () => JudgeEngine | undefined;
  engine?: JudgeEngine;
  sessionId?: string;
}

/**
 * Ask `memory.inject` about a ranked candidate set.
 *
 * Answers "keep every candidate" for everything that is not a confident verdict
 * — no engine, mode `off`, shadow, gray, a missing answer, a mode flip between
 * the check and the call — and never rejects on its own: the engine's
 * `decideMany` is contractually non-throwing. A throwing judge accessor does
 * surface from here, which is why the gate that calls it is the one holding the
 * try/catch (`judgeInjectionExclusions`).
 */
export async function judgeMemoryInjection(
  input: JudgeMemoryInjectionInput,
): Promise<JudgeMemoryInjectionResult> {
  const candidates = input.candidates;
  if (candidates.length === 0) return { asked: false, excludeIds: [] };

  const engine = input.judgeGet?.() ?? currentJudgeEngine() ?? input.engine;
  if (!engine) return { asked: false, excludeIds: [] };
  if (engine.modeFor(MEMORY_INJECT_POINT_ID) === 'off') return { asked: false, excludeIds: [] };

  const keys = memoryInjectKeys(candidates.length);
  const questionCandidates = candidates.map((candidate, index) => ({
    key: keys[index]!,
    text: candidate.digest,
  }));
  const verdict = await engine.decideMany(
    createMemoryInjectSpec(questionCandidates),
    {
      state: { request: input.request, candidates: questionCandidates },
      sessionId: input.sessionId,
    },
    input.signal,
  );

  // Shadow asks + ledgers but never changes the block; gray/fallback land on
  // `keep-all`. A mode flip between the check above and the call is the same.
  if (verdict.mode !== 'active' || verdict.source !== 'judge') {
    return { asked: true, excludeIds: [] };
  }
  if (verdict.outcome.action !== 'keep') return { asked: true, excludeIds: [] };

  const keptKeys = new Set(verdict.outcome.ids);
  const excludeIds = candidates
    .filter((_candidate, index) => !keptKeys.has(keys[index]!))
    .map((candidate) => candidate.id);
  return { asked: true, excludeIds };
}
