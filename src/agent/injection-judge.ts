/**
 * `memory.inject` gate (action #2): may the judge EXCLUDE a recalled memory
 * from this turn's `<memory_context>` block?
 *
 * The answer is bounded four ways, and every bound is on the exclusion side
 * because a missing memory costs a turn tokens while a wrongly dropped one
 * costs the answer:
 *
 * - **Opt-in.** The transform consults this module on every build that has a
 *   memory lane, but nothing is asked unless a judge engine resolves and
 *   `judgeMemoryInjection` finds the point mode `active` (default `off`). No
 *   engine, point `off`, `shadow`, gray, timeout, outage → today's block, byte
 *   for byte.
 * - **Pool `current` is never judged.** That pool is the session's own live
 *   memory (plan §8 S8 scope), where "topically different" is the normal case
 *   for a follow-up question ("继续", "第 3 点再展开") — exactly the material the
 *   model needs and cannot re-derive. It is also left out of the cap's
 *   denominator: the cap bounds what the judge may take, not what exists.
 * - **Never more than half of the judged candidates.** `floor(n/2)` — so a
 *   one-candidate lane is never emptied, and a judge that fires on everything
 *   still leaves half the material the retriever ranked.
 * - **One hard budget for the whole judgement** (default
 *   {@link INJECTION_JUDGE_BUDGET_MS}). A judge call is worth at most 800 ms of
 *   a turn: past that the block is the pre-judge block.
 *
 * The classifier is injected (`InjectionJudgeClassifier`), so this module has
 * no engine, no ledger and no network import: it decides whether to ask, with
 * what envelope, and what to do with the answer. Tests drive it with a stub;
 * production wires `judgeMemoryInjection` from
 * `src/judge/decisions/memory-inject.ts` (the per-call spec, its 0.9 threshold
 * and the ledger line).
 *
 * Order is preserved: the survivors are the input candidates minus the excluded
 * ids, so the block stays in rank order — rank fusion decides the order, this
 * only decides membership.
 */

import type { Logger } from 'pino';
import { MEMORY_INJECT_MAX_CANDIDATES } from '../judge/decisions/memory-inject.js';

/** Hard budget for one build's judgement, in milliseconds. */
export const INJECTION_JUDGE_BUDGET_MS = 800;

/**
 * The pool whose memories are never judged (session-current, by design — see
 * the module doc).
 */
export const NEVER_JUDGED_POOL = 'current';

/** One recalled memory offered to the gate. */
export interface InjectionJudgeCandidate {
  /** `memories.id` — the only thing the caller maps back on. */
  id: string;
  /** Pool the memory was retrieved from (`RetrievedMemory.sourcePool`). */
  pool?: string;
  /** Short digest of the memory content; this is what the judge reads. */
  digest: string;
}

/** One candidate as the classifier sees it, after the envelope has run. */
export interface JudgedInjectionCandidate {
  id: string;
  digest: string;
}

/** What the classifier answered. Empty `excludeIds` = keep every candidate. */
export interface InjectionJudgeVerdict {
  excludeIds: readonly string[];
}

/**
 * The gate's answer for one build.
 *
 * `answered` separates "the judge looked and kept everything" from "nobody
 * looked" (mode off, no engine, budget expired, outage). The caller uses it for
 * the per-turn verdict memo: a real answer is worth reusing for the rest of the
 * turn, a skip is not worth remembering.
 */
export interface InjectionExclusionResult {
  excludedIds: readonly string[];
  answered: boolean;
}

/**
 * The injected judge. `signal` aborts when the gate's budget expires; an
 * implementation that ignores it is still safe (the gate stops waiting, and the
 * late result is discarded).
 */
export type InjectionJudgeClassifier = (input: {
  request: string;
  candidates: readonly JudgedInjectionCandidate[];
  signal: AbortSignal;
}) => Promise<InjectionJudgeVerdict>;

export interface JudgeInjectionExclusionsInput {
  /** The turn's user text. */
  request: string;
  /** Ranked candidates, best first. */
  candidates: readonly InjectionJudgeCandidate[];
  /** Injected judge (see `InjectionJudgeClassifier`). */
  classify: InjectionJudgeClassifier;
  /** Override the hard budget; tests use a few milliseconds. */
  budgetMs?: number;
  logger?: Pick<Logger, 'debug' | 'warn'>;
}

/**
 * The candidates this build may drop. Never throws and never blocks longer than
 * the budget; every failure comes back as `excludedIds: []` — "keep everything".
 *
 * Two properties are worth stating because they are what the tests pin:
 * the `current` pool is filtered out before anything is asked, and when the
 * judge flags more candidates than the cap allows, the ones dropped are the
 * best-ranked flagged ones (rank order): a topically similar head candidate is
 * the blind spot this point exists for, and the tail then keeps the block half
 * full instead of empty.
 */
export async function judgeInjectionExclusions(
  input: JudgeInjectionExclusionsInput,
): Promise<InjectionExclusionResult> {
  const judged = input.candidates
    .filter((candidate) => candidate.pool !== NEVER_JUDGED_POOL)
    .slice(0, MEMORY_INJECT_MAX_CANDIDATES);
  const maxExclusions = Math.floor(judged.length / 2);
  // Nothing could be dropped: do not spend a judge call to learn that.
  if (maxExclusions === 0) return { excludedIds: [], answered: false };

  const budgetMs = input.budgetMs ?? INJECTION_JUDGE_BUDGET_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = input.classify({
      request: input.request,
      candidates: judged.map((candidate) => ({ id: candidate.id, digest: candidate.digest })),
      signal: controller.signal,
    });
    // Both arms settle: a late rejection must not surface as an unhandled one
    // after the gate has already moved on.
    const settled = call.then(
      (verdict) => ({ kind: 'answer' as const, verdict }),
      (err: unknown) => ({ kind: 'error' as const, err }),
    );
    const expired = new Promise<{ kind: 'budget' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'budget' }), budgetMs);
    });

    const outcome = await Promise.race([settled, expired]);
    if (outcome.kind === 'budget') {
      controller.abort();
      input.logger?.debug(
        { budgetMs, candidates: judged.length },
        'memory.inject budget expired — keeping every candidate',
      );
      return { excludedIds: [], answered: false };
    }
    if (outcome.kind === 'error') {
      input.logger?.warn(
        { err: outcome.err, candidates: judged.length },
        'memory.inject judgement failed — keeping every candidate',
      );
      return { excludedIds: [], answered: false };
    }

    const flagged = new Set(outcome.verdict.excludeIds);
    const excluded = judged
      .filter((candidate) => flagged.has(candidate.id))
      .slice(0, maxExclusions)
      .map((candidate) => candidate.id);
    if (excluded.length > 0) {
      input.logger?.debug(
        { excluded, judged: judged.length, requested: flagged.size },
        'memory.inject excluded confidently unrelated memories',
      );
    }
    return { excludedIds: excluded, answered: true };
  } catch (err) {
    input.logger?.warn(
      { err, candidates: judged.length },
      'memory.inject gate failed — keeping every candidate',
    );
    return { excludedIds: [], answered: false };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
