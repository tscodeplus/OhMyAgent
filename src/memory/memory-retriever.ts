import type Database from 'better-sqlite3';
import type { MemoryRepository } from './repositories/memory-repository.js';
import type { Memory } from './repositories/memory-repository.js';
import type { EmbeddingRepository } from './repositories/embedding-repository.js';
import type { EmbeddingClient } from '../provider/embedding-client.js';
import type { CircuitBreaker } from './circuit-breaker.js';
import { QueryResultCache } from './query-result-cache.js';
import { hashContent, bufferToFloat32Array } from './repositories/index.js';
import type { EmbeddingCacheRepository } from './repositories/embedding-cache-repository.js';
import { expandQuery } from './query-expansion.js';
import type { ExpandedQuery } from './query-expansion.js';
import { withTimeout } from '../shared/with-timeout.js';
import { parseEpochMs } from '../shared/timestamp.js';
import { ftsSearch, ftsSearchJieba } from './fts.js';
import type { FtsSearchResult } from './fts.js';
import { rrfMerge } from './rrf-merge.js';
import type { SourceResult, MergedResult } from './rrf-merge.js';
import { applyTemporalDecay } from './temporal-decay.js';
import type { DecayConfig } from './temporal-decay.js';
import { expandQueryLLM } from './query-expansion-llm.js';
import type { LLMExpansionConfig } from './query-expansion-llm.js';
import { matchesMemoryAccess, policyFromRetrievalOptions } from './memory-access-policy.js';
import type { MemoryAccessPolicy, MemoryPool } from './memory-access-policy.js';
import type { RetrievalPolicy } from './retrieval/retrieval-policy.js';
import { agentAwareRecallPolicy } from './retrieval/retrieval-policy.js';
import { CandidateSelector } from './retrieval/candidate-selector.js';
import { errorForObservation, hashForObservation, memoryObservability } from './observability.js';
import { rerankMemoryResults } from './retrieval/reranker.js';
import type { RerankOptions } from './retrieval/reranker.js';
import { extractQueryTerms } from './repositories/memory-term-repository.js';
import {
  planStructuredQueries,
  extractSpeaker,
  augmentSlotQueries,
  DEFAULT_PLANNER_CONFIG,
} from './query-planner.js';
import type { PlannerConfig } from './query-planner.js';
import { coverageMerge } from './coverage-merge.js';
import type { SlotSourceLists } from './coverage-merge.js';
import { LRUCache } from 'lru-cache';

export interface RetrievalOptions {
  query: string;
  topK?: number; // default 3
  scope?: string;
  scopeKey?: string;
  /** Scene identifier — mapped to scopeKey for scene-scoped retrieval. */
  sceneId?: string;
  minScore?: number; // default 0.01
  /** Skip vector/cosine search, use text LIKE only (no embedding API call). */
  textOnly?: boolean;
  /** Scope filter applied only to text LIKE fallback (not vector/cosine). When unset, uses `scope`. */
  textScope?: string;
  /** Agent ID used for private/shared memory visibility filtering. */
  agentId?: string;
  /** Optional kind filter. */
  kind?: string | string[];
}

export interface RetrievedMemory {
  id: string;
  content: string;
  scope: string;
  scopeKey?: string;
  kind: string;
  score: number;
  createdAt: number;
  /**
   * `memories.updated_at` as epoch milliseconds — when the row was last
   * written, which `createdAt` cannot answer once a memory is corrected in
   * place. Optional for callers that build a result without loading the row
   * (`fallback-retriever`); every path inside this class populates it.
   */
  updatedAt?: number;
  sourcePool?: string;
}

const DEFAULT_TOP_K = 3;
const DEFAULT_MIN_SCORE = 0.01;

// ── Concurrency limiter ──

/**
 * Process an array of async tasks with bounded concurrency.
 * Prevents flooding the embedding API with too many simultaneous requests
 * when slot × query × source fan-out produces many search tasks.
 */
async function concurrentMap<T, R>(
  items: T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  const workers: Promise<void>[] = [];
  for (let w = 0; w < Math.min(concurrency, items.length); w++) {
    workers.push(
      (async () => {
        while (nextIndex < items.length) {
          const i = nextIndex++;
          results[i] = await fn(items[i], i);
        }
      })(),
    );
  }

  await Promise.all(workers);
  return results;
}
const DEFAULT_FULL_SCAN_MAX_EMBEDDINGS = 5000;

/**
 * Serialize only the fields `CandidateSelector.selectIds()` reads, so two
 * policies that produce the same WHERE clause share one memo entry.
 */
function candidatePolicyKey(policy: RetrievalPolicy): string {
  const access = policy.access;
  const kind = Array.isArray(access.kind) ? access.kind.join(',') : (access.kind ?? '');
  return [
    policy.activeOnly === false ? '0' : '1',
    access.pool ?? '',
    access.agentId ?? '',
    access.scope ?? '',
    access.scopeKey ?? '',
    kind,
  ].join('\u0000');
}

/**
 * Recall-depth knobs. Larger values let weak-margin (e.g. semantic) hits enter
 * the candidate pool before reranking pulls the right ones up. Defaults match
 * the pre-tuning behavior, so this is a no-op unless overridden.
 */
export interface RecallConfig {
  /** Per-source prefilter = max(topK * prefilterMultiplier, prefilterMin). */
  prefilterMultiplier: number;
  prefilterMin: number;
  /** Candidates kept after RRF/coverage merge = topK * mergeCandidateMultiplier. */
  mergeCandidateMultiplier: number;
  /**
   * Per-item recall char cap (0 = disabled). Oversized items are truncated in
   * score order with an ellipsis marker instead of being dropped wholesale.
   * Mirrors TencentDB-Agent-Memory's `recall.maxCharsPerMemory`.
   */
  maxCharsPerMemory: number;
  /** Total recall char budget across the final result set (0 = no cap).
   * Items that would overflow the budget are dropped in score order; the first
   * item alone is truncated to fit rather than dropped. Mirrors TDAM's
   * `recall.maxTotalRecallChars`.
   *
   * Two layers, read together: this is the *retriever* cap and bounds every
   * consumer, including tool-call results (which have no per-turn pool); the
   * per-turn injection pool in `agent/context-transform.ts` (default 800
   * tokens ≈ 1600 chars by the shared estimator) is the final constraint on the
   * *injection* path alone. On that path the pool trims first — 2000 chars ≈
   * 1000 estimated tokens — so this knob only binds where there is no pool.
   * Raising one without the other is invisible in either direction. */
  maxTotalRecallChars: number;
  /**
   * Score multiplier for a `scope: 'session'` memory whose `scope_key` is a
   * *different* session than the one being recalled for.
   *
   * Session summaries are written every `summarize_interval` messages and kept
   * forever, so every past session's narrative used to be a full-weight
   * candidate in the same-agent pool — the longest possible injection for the
   * weakest possible claim on the current turn. They are still legitimate
   * recall (that is what `session_search` does), so they are re-weighted, not
   * dropped. `1.0` disables the dimension and reproduces the pre-S8 ranking
   * exactly, which is what makes this rollback-able through config alone.
   * A caller that passes no session (`retrieveGrouped` without `scopeKey`) has
   * nothing to compare against and keeps weight 1, i.e. unchanged.
   */
  crossSessionWeight: number;
}

export const DEFAULT_RECALL_CONFIG: RecallConfig = {
  prefilterMultiplier: 5,
  prefilterMin: 20,
  mergeCandidateMultiplier: 3,
  // Non-zero by default (plan §8 S5): the memory lane is the one injection
  // lane that used to be unbudgeted, and a single memory may hold 2000 chars
  // (`isSafe`). 800/2000 bounds five memories to one context-window page
  // instead of ~10k chars; 0 still means "no cap" for anyone who wants the
  // old behaviour back.
  maxCharsPerMemory: 800,
  maxTotalRecallChars: 2000,
  crossSessionWeight: 0.6,
};

/**
 * Enforce recall character budgets on an already-ranked result list.
 * Results arrive sorted by score descending; trimming/dropping therefore walks
 * the list from the most relevant item to the least. 0-valued knobs are no-ops.
 */
export function applyRecallCharBudget(
  results: RetrievedMemory[],
  config: Pick<RecallConfig, 'maxCharsPerMemory' | 'maxTotalRecallChars'>,
): RetrievedMemory[] {
  const perItem = config.maxCharsPerMemory;
  const total = config.maxTotalRecallChars;
  if (perItem <= 0 && total <= 0) return results;

  const kept: RetrievedMemory[] = [];
  let used = 0;
  for (const result of results) {
    let content = result.content;
    if (perItem > 0 && content.length > perItem) {
      content = `${content.slice(0, perItem)}…`;
    }
    if (total > 0 && used + content.length > total) {
      if (kept.length === 0) {
        // Keep at least the top item even when it alone exceeds the budget.
        content = `${content.slice(0, total)}…`;
        used += content.length;
        kept.push({ ...result, content });
      }
      // Budget exhausted for this item — skip it but keep scanning smaller
      // (still score-ordered) items that may fit the remaining budget.
      continue;
    }
    used += content.length;
    kept.push({ ...result, content });
  }
  return kept;
}

export interface MemoryRetrieverOptions {
  /** Core dependencies (required). */
  memoryRepository: MemoryRepository;
  embeddingRepository: EmbeddingRepository;
  embeddingClient: Pick<EmbeddingClient, 'model' | 'isConfigured' | 'embedOne'>;
  embeddingCacheRepo: EmbeddingCacheRepository;
  db: Database.Database;

  /** LLM query expansion config (default undefined — disabled). */
  expansionConfig?: LLMExpansionConfig;
  /** Circuit breaker for embedding API calls. */
  embeddingBreaker?: CircuitBreaker;
  /** Temporal decay parameters. */
  decayConfig?: Partial<DecayConfig>;
  /** Minimum similarity score for recall (default 0.01). */
  defaultMinScore?: number;
  /** Memories returned when the caller names no `topK` (default 3). */
  defaultTopK?: number;
  /** Max embeddings before falling back to full scan (default 5000). */
  fullScanMaxEmbeddings?: number;
  /** Timeout for embedding API calls in ms (default 10_000). */
  queryEmbeddingTimeoutMs?: number;
  /** Structured query planner config. */
  plannerConfig?: PlannerConfig;
  /** Recall tuning knobs. */
  recallConfig?: RecallConfig;
  /** Max concurrency for memory search tasks (vector, FTS, term). Default 8. */
  searchConcurrency?: number;
}

export class MemoryRetriever {
  private readonly memoryRepository: MemoryRepository;
  private readonly embeddingRepository: EmbeddingRepository;
  private readonly embeddingClient: Pick<EmbeddingClient, 'model' | 'isConfigured' | 'embedOne'>;
  private readonly embeddingCacheRepo: EmbeddingCacheRepository;
  private readonly db: Database.Database;
  private readonly expansionConfig: LLMExpansionConfig | undefined;
  private readonly embeddingBreaker: CircuitBreaker | undefined;
  private decayConfig: Partial<DecayConfig> | undefined;
  private defaultMinScore: number;
  private defaultTopK: number;
  private readonly fullScanMaxEmbeddings: number;
  private queryEmbeddingTimeoutMs: number;
  private readonly plannerConfig: PlannerConfig;
  private recallConfig: RecallConfig;
  private searchConcurrency: number;
  private queryCache: QueryResultCache;
  /**
   * Short-TTL cache for retrieveGrouped() results. retrieveGrouped bypasses
   * the per-pool QueryResultCache (pool weighting transforms scores), so
   * without this every call pays 3× (vector + FTS + term) synchronous scans.
   * TTL is short (30s) so freshly written memories are picked up quickly.
   */
  private groupedCache = new LRUCache<string, RetrievedMemory[]>({
    max: 300,
    ttl: 30_000,
  });
  /**
   * In-flight query embeddings, keyed exactly like the embedding cache.
   *
   * retrieveGrouped() fans out to three pools with `Promise.all`, so all three
   * read the cache in the same tick — before any of them has written its result
   * back. Without this map every turn paid three identical `embedOne()` calls
   * (three billings, three latencies) for one query. The entry is dropped once
   * the request settles; the embedding cache is the durable layer.
   */
  private embedInflight = new Map<string, Promise<Float32Array | undefined>>();
  /**
   * Candidate-ID selections, memoized per policy fingerprint.
   *
   * `CandidateSelector.selectIds()` runs `SELECT m.id FROM memories m WHERE …`
   * and materialises every matching id. It does not depend on the query — only
   * on the policy — yet the pipeline calls it once per (query variant × pool):
   * with the rule-based planner enabled and three pools that is up to dozens of
   * identical synchronous scans per turn. TTL matches the grouped result cache,
   * so a memory written now is still a candidate on the next turn.
   */
  private candidateIdCache = new LRUCache<string, { ids: string[] | null }>({
    max: 64,
    ttl: 30_000,
  });
  private candidateSelector: CandidateSelector;

  constructor(options: MemoryRetrieverOptions) {
    this.memoryRepository = options.memoryRepository;
    this.embeddingRepository = options.embeddingRepository;
    this.embeddingClient = options.embeddingClient;
    this.embeddingCacheRepo = options.embeddingCacheRepo;
    this.db = options.db;
    this.expansionConfig = options.expansionConfig;
    this.embeddingBreaker = options.embeddingBreaker;
    this.decayConfig = options.decayConfig;
    this.defaultMinScore = options.defaultMinScore ?? DEFAULT_MIN_SCORE;
    this.defaultTopK = options.defaultTopK ?? DEFAULT_TOP_K;
    this.fullScanMaxEmbeddings = options.fullScanMaxEmbeddings ?? DEFAULT_FULL_SCAN_MAX_EMBEDDINGS;
    this.queryEmbeddingTimeoutMs = options.queryEmbeddingTimeoutMs ?? 10_000;
    this.plannerConfig = options.plannerConfig ?? DEFAULT_PLANNER_CONFIG;
    this.recallConfig = options.recallConfig ?? DEFAULT_RECALL_CONFIG;
    this.searchConcurrency = options.searchConcurrency ?? 8;

    this.queryCache = new QueryResultCache();
    this.candidateSelector = new CandidateSelector(this.db);
  }

  async retrieve(options: RetrievalOptions): Promise<RetrievedMemory[]> {
    // sceneId maps to scopeKey for scene-scoped retrieval
    const effectiveOptions = options.sceneId ? { ...options, scopeKey: options.sceneId } : options;

    const accessPolicy = policyFromRetrievalOptions(effectiveOptions);
    return this.retrieveWithPolicy(
      effectiveOptions,
      {
        access: accessPolicy,
        includeTemporalDecay: true,
        activeOnly: true,
      },
      true,
    );
  }

  private async retrieveWithPolicy(
    effectiveOptions: RetrievalOptions,
    retrievalPolicy: RetrievalPolicy,
    useCache: boolean,
    sourcePool?: MemoryPool,
  ): Promise<RetrievedMemory[]> {
    const { topK, minScore } = this.resolveDefaults(effectiveOptions);

    // Text-only mode: skip vector search entirely
    if (effectiveOptions.textOnly) {
      const results = await this.textFallback(effectiveOptions, retrievalPolicy.access);
      return results;
    }

    // Phase 1: Check result cache
    const cached = useCache
      ? this.queryCache?.get(
          effectiveOptions.query,
          topK,
          effectiveOptions.scope,
          effectiveOptions.scopeKey,
          effectiveOptions.agentId,
          effectiveOptions.kind,
          minScore,
        )
      : undefined;
    if (cached) return cached;

    // Phase 2.5: Multi-query expansion (LLM-driven, score-gated, rule-based fallback).
    // Only runs when expansion is enabled. We first probe the original query with a
    // cheap hybrid recall; if the strongest raw similarity already clears the trigger
    // threshold, recall is good enough and we skip the LLM entirely. This bounds the
    // expansion cost to queries that actually have weak recall (the lexical-gap cases).
    // When disabled, neither the probe nor the LLM runs — the pre-expansion fast path.
    let variants: ExpandedQuery[] = [];
    if (this.expansionConfig?.enabled) {
      try {
        const [probeVec, probeFts, probeTerm] = await Promise.all([
          this.vectorSearch(effectiveOptions, retrievalPolicy, sourcePool),
          this.ftsSearchWrapper(effectiveOptions, retrievalPolicy.access, sourcePool),
          this.termSearchWrapper(effectiveOptions, retrievalPolicy.access, sourcePool),
        ]);
        // Only the vector cosine score is an ABSOLUTE similarity in [0,1]. FTS and
        // term scores are min-max normalized WITHIN their own result set (see
        // fts.ts), so their max is ≈1.0 whenever ≥2 distinct ranks exist —
        // regardless of true relevance. Gating on those would make the trigger fire
        // (i.e. skip expansion) for essentially every query that has any lexical
        // hit, defeating the score-gate. We therefore gate purely on vector recall:
        // weak/absent vector similarity is exactly the lexical-gap case expansion is
        // meant to rescue. No vector hit → initialMaxScore 0 → expansion runs.
        void probeFts;
        void probeTerm;
        const initialMaxScore = Math.max(0, ...probeVec.map((r) => r.score));
        const result = await expandQueryLLM(
          effectiveOptions.query,
          this.expansionConfig,
          initialMaxScore,
        );
        variants = result.variants;
      } catch (err) {
        memoryObservability.record('memory.vector.failed', {
          stage: 'query_expansion',
          queryHash: hashForObservation(effectiveOptions.query),
          error: errorForObservation(err),
        });
        // Expansion failure → proceed with single query
      }
    }

    // Phase 3: Intent-aware planning. Commonality/attribute intents route through
    // coverage merge (per-entity slots); all other intents keep the flat RRF path.
    const plan = planStructuredQueries(effectiveOptions.query, {
      enabled: this.plannerConfig.enabled,
      maxEntities: this.plannerConfig.maxEntities,
    });
    const useCoverage =
      this.plannerConfig.commonalityCoverage &&
      (plan.intent === 'commonality' || plan.intent === 'attribute') &&
      plan.slots.length > 1;

    let merged: MergedResult[];
    let rerankOptions: RerankOptions | undefined;

    if (useCoverage) {
      // Feed LLM-expansion variants into each slot so attribute/commonality
      // lookups also benefit from lexical variants (e.g. martial arts → kickboxing).
      const variantQueries = variants
        .map((v) => v.filteredTokens.join(' '))
        .filter((q) => q.length > 0);
      const slotLists: SlotSourceLists[] = await Promise.all(
        plan.slots.map(async (slot) => {
          const slotQueries = augmentSlotQueries(slot, variantQueries);
          const perQuery = await Promise.all(
            slotQueries.map(async (q) => {
              const opts = { ...effectiveOptions, query: q };
              return Promise.all([
                this.vectorSearch(opts, retrievalPolicy, sourcePool),
                this.ftsSearchWrapper(opts, retrievalPolicy.access, sourcePool),
                this.termSearchWrapper(opts, retrievalPolicy.access, sourcePool),
              ]);
            }),
          );
          return { slotId: slot.slotId, lists: perQuery.flat() };
        }),
      );
      merged = coverageMerge(
        slotLists,
        60,
        topK * this.recallConfig.mergeCandidateMultiplier,
        this.plannerConfig.perSlotFloor,
      );
      rerankOptions = {
        targetSpeakers: plan.entities,
        speakerBoost: this.plannerConfig.speakerBoost,
      };
    } else {
      // Flat path — identical to pre-planner behavior.
      const plannedQueries = plan.flatQueries
        .filter((item) => item.reason !== 'original')
        .map((item) => item.query);
      const variantOpts = [...plannedQueries, ...variants.map((v) => v.filteredTokens.join(' '))]
        .filter((q) => q.length > 0)
        .map((query) => ({ ...effectiveOptions, query }));
      const allQueries = [effectiveOptions, ...variantOpts];

      const searchTasks = allQueries.flatMap((opts) => [
        this.vectorSearch(opts, retrievalPolicy, sourcePool),
        this.ftsSearchWrapper(opts, retrievalPolicy.access, sourcePool),
        this.termSearchWrapper(opts, retrievalPolicy.access, sourcePool),
      ]);

      const allResults = await concurrentMap(searchTasks, (task) => task, this.searchConcurrency);
      merged = rrfMerge(allResults, 60, topK * this.recallConfig.mergeCandidateMultiplier);
    }

    // Phase 3: Temporal decay
    const decayed = applyTemporalDecay(merged, this.decayConfig);
    const expandedByMetadata = this.expandByMemoryMetadata(
      decayed,
      retrievalPolicy.access,
      sourcePool,
    );
    const reranked = rerankMemoryResults(effectiveOptions.query, expandedByMetadata, rerankOptions);

    // Filter by minScore, then cut to topK: expanding after truncation used to
    // append neighbours on top of a full page (callers asked for topK and got
    // topK + 3) and let them bypass ranking entirely.
    const qualified = reranked.filter((r) => r.score >= minScore);
    const finalList = qualified.sort((a, b) => b.score - a.score).slice(0, topK);

    // Enrich with full memory data, then enforce recall char budgets
    const results = applyRecallCharBudget(this.enrichResults(finalList), this.recallConfig);

    // Phase 1: Cache results
    if (useCache)
      this.queryCache?.set(
        effectiveOptions.query,
        topK,
        effectiveOptions.scope,
        effectiveOptions.scopeKey,
        results,
        effectiveOptions.agentId,
        effectiveOptions.kind,
        minScore,
      );

    return results;
  }

  clearCache(): void {
    this.queryCache?.clear();
    this.groupedCache.clear();
    this.candidateIdCache.clear();
  }

  /**
   * Apply the recall knobs that came from `config.yaml`.
   *
   * These are read off the object on every retrieval, so a settings save has to
   * push them in here: they used to be constructor-only, which meant
   * `memory.recallTopK` / `recallMinScore` / `decayHalfLifeDays` / `recall.*`
   * looked saved in the settings tab while recall kept running with whatever the
   * process booted with (a restart was the only way to apply them).
   *
   * The caches are keyed by the old numbers, so they cannot survive the change.
   */
  updateRecallDefaults(patch: {
    topK?: number;
    minScore?: number;
    decayConfig?: Partial<DecayConfig>;
    queryEmbeddingTimeoutMs?: number;
    recallConfig?: RecallConfig;
    searchConcurrency?: number;
  }): void {
    if (typeof patch.topK === 'number' && Number.isFinite(patch.topK) && patch.topK > 0) {
      this.defaultTopK = Math.floor(patch.topK);
    }
    if (typeof patch.minScore === 'number' && Number.isFinite(patch.minScore)) {
      this.defaultMinScore = patch.minScore;
    }
    if (patch.decayConfig) this.decayConfig = patch.decayConfig;
    if (typeof patch.queryEmbeddingTimeoutMs === 'number' && patch.queryEmbeddingTimeoutMs > 0) {
      this.queryEmbeddingTimeoutMs = patch.queryEmbeddingTimeoutMs;
    }
    if (patch.recallConfig) this.recallConfig = patch.recallConfig;
    if (typeof patch.searchConcurrency === 'number' && patch.searchConcurrency > 0) {
      this.searchConcurrency = patch.searchConcurrency;
    }
    this.clearCache();
  }

  /**
   * Candidate ids for a policy, memoized for the cache window.
   * `null` (no narrowing) is cached too — it is the expensive full-table case.
   */
  private selectCandidates(policy: RetrievalPolicy): string[] | null {
    const key = candidatePolicyKey(policy);
    const cached = this.candidateIdCache.get(key);
    if (cached !== undefined) return cached.ids;
    const ids = this.candidateSelector.selectIds(policy);
    this.candidateIdCache.set(key, { ids });
    return ids;
  }

  private async vectorSearch(
    options: RetrievalOptions,
    policy: RetrievalPolicy,
    sourcePool?: MemoryPool,
  ): Promise<SourceResult[]> {
    try {
      const queryEmbedding = await this.getQueryEmbedding(options.query);
      if (!queryEmbedding) return [];

      const limit = this.prefilterLimit(options.topK ?? this.defaultTopK);
      const candidateIds = this.selectCandidates(policy);
      const embeddingCount =
        typeof this.embeddingRepository.count === 'function' ? this.embeddingRepository.count() : 0;
      const vecAvailable = this.embeddingRepository.isVecAvailable?.() ?? false;

      if (candidateIds === null && embeddingCount > this.fullScanMaxEmbeddings) {
        memoryObservability.record('memory.vector.full_scan_skipped', {
          queryHash: hashForObservation(options.query),
          embeddingCount,
          fullScanMaxEmbeddings: this.fullScanMaxEmbeddings,
          scope: options.scope,
          kind: Array.isArray(options.kind) ? options.kind.join(',') : options.kind,
        });
        return [];
      }

      // The same bound applies to a *bounded-looking* candidate set: with no
      // sqlite-vec index the cosine lane loads every candidate's embedding blob
      // into JS, on the request path, once per (query variant × pool). Above the
      // bound that is a multi-megabyte synchronous stall on the device class
      // this gateway targets, so skip the lane rather than block the loop — the
      // same trade-off `searchSimilar()` already documents for the write path.
      // FTS and term lanes still run, so the turn degrades rather than fails.
      if (
        !vecAvailable &&
        candidateIds !== null &&
        candidateIds.length > this.fullScanMaxEmbeddings
      ) {
        memoryObservability.record('memory.vector.full_scan_skipped', {
          queryHash: hashForObservation(options.query),
          candidateCount: candidateIds.length,
          fullScanMaxEmbeddings: this.fullScanMaxEmbeddings,
          reason: 'candidate_scan_bound',
          scope: options.scope,
          kind: Array.isArray(options.kind) ? options.kind.join(',') : options.kind,
        });
        return [];
      }

      const vectorResults = vecAvailable
        ? this.embeddingRepository.vecSearch(queryEmbedding, limit, candidateIds)
        : [];
      // The cosine scan is a repair path, not a second opinion: it exists for
      // embeddings missing from the vec0 index (failed inserts before a
      // backfill). When the index is complete an empty vec result IS the
      // answer, and re-scoring every candidate in JS only repeats it -- at
      // 90-800ms per call depending on table size (scripts/bench-memory-read).
      const needsCosine =
        !vecAvailable || (this.embeddingRepository.vecIndexIncomplete?.() ?? true);
      if (vecAvailable && needsCosine && vectorResults.length === 0) {
        // Rare branch, so the synchronous observability write is cheap here:
        // the index is short of rows and the JS scan is paying for it.
        memoryObservability.record('memory.vector.cosine_repair', {
          queryHash: hashForObservation(options.query),
          candidateCount: candidateIds === null ? embeddingCount : candidateIds.length,
          scope: options.scope,
          kind: Array.isArray(options.kind) ? options.kind.join(',') : options.kind,
        });
      }
      const cosineResults =
        vectorResults.length > 0
          ? vectorResults
          : needsCosine
            ? this.embeddingRepository.cosineSearch(queryEmbedding, limit, candidateIds)
            : [];
      return this.toSourceResults(
        cosineResults.map((r) => ({ memoryId: r.memory_id, distance: 1 - r.score })),
        vectorResults.length > 0 ? 'vector' : 'cosine',
        policy.access,
        sourcePool,
      );
    } catch (err) {
      memoryObservability.record('memory.vector.failed', {
        queryHash: hashForObservation(options.query),
        scope: options.scope,
        kind: Array.isArray(options.kind) ? options.kind.join(',') : options.kind,
        error: errorForObservation(err),
      });
      return []; // Vector search failure → empty results, FTS5 still runs
    }
  }

  private async ftsSearchWrapper(
    options: RetrievalOptions,
    policy: MemoryAccessPolicy,
    sourcePool?: MemoryPool,
  ): Promise<SourceResult[]> {
    try {
      const expanded = expandQuery(options.query);
      if (!expanded.ftsQuery) return [];

      const limit = this.prefilterLimit(options.topK ?? this.defaultTopK);
      const textScope = options.textScope ?? options.scope;

      // Prefer jieba FTS for Chinese text recall, fall back to original FTS5
      const results = ftsSearchJieba(this.db, options.query, limit, textScope, options.scopeKey);

      if (results.length > 0) return this.ftsSourceResults(results, policy, sourcePool);

      // Fallback: original FTS5 with query-expansion tokenization
      const legacyResults = ftsSearch(
        this.db,
        expanded.ftsQuery,
        limit,
        textScope,
        options.scopeKey,
      );
      if (legacyResults.length > 0) return this.ftsSourceResults(legacyResults, policy, sourcePool);

      // FTS5 no results → legacy LIKE fallback
      return this.legacyLikeSourceResults(options, policy, sourcePool);
    } catch (err) {
      memoryObservability.record('memory.fts.failed', {
        queryHash: hashForObservation(options.query),
        scope: options.scope,
        kind: Array.isArray(options.kind) ? options.kind.join(',') : options.kind,
        error: errorForObservation(err),
      });
      return [];
    }
  }

  private ftsSourceResults(
    results: FtsSearchResult[],
    policy: MemoryAccessPolicy,
    sourcePool?: MemoryPool,
  ): SourceResult[] {
    const memories = this.loadMemoriesById(results.map((r) => r.memoryId));
    return results.flatMap((r) => {
      const memory = memories.get(r.memoryId);
      if (!memory || !matchesMemoryAccess(memory, policy)) return [];
      return [
        {
          id: r.memoryId,
          content: r.content,
          score: r.normalizedScore,
          source: 'fts5' as const,
          scope: memory.scope,
          scopeKey: memory.scope_key,
          kind: memory.kind,
          createdAt: parseEpochMs(memory.created_at),
          sourcePool,
          speaker: extractSpeaker(r.content, memory.metadata),
        },
      ];
    });
  }

  private async termSearchWrapper(
    options: RetrievalOptions,
    policy: MemoryAccessPolicy,
    sourcePool?: MemoryPool,
  ): Promise<SourceResult[]> {
    try {
      const terms = [...new Set(extractQueryTerms(options.query))].slice(0, 16);
      if (terms.length === 0) return [];
      const placeholders = terms.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `
        SELECT mt.memory_id AS memoryId, SUM(mt.weight) AS score
        FROM memory_terms mt
        JOIN memories m ON m.id = mt.memory_id
        WHERE mt.term IN (${placeholders})
          AND m.status = 'active'
        GROUP BY mt.memory_id
        ORDER BY score DESC
        LIMIT ?
      `,
        )
        .all(...terms, this.prefilterLimit(options.topK ?? this.defaultTopK)) as Array<{
        memoryId: string;
        score: number;
      }>;

      const memories = this.loadMemoriesById(rows.map((row) => row.memoryId));
      return rows.flatMap((row) => {
        const memory = memories.get(row.memoryId);
        if (!memory || !matchesMemoryAccess(memory, policy)) return [];
        return [
          {
            id: row.memoryId,
            content: memory.content,
            score: Math.min(1, row.score / Math.max(1, terms.length)),
            source: 'terms' as const,
            scope: memory.scope,
            scopeKey: memory.scope_key,
            kind: memory.kind,
            createdAt: parseEpochMs(memory.created_at),
            sourcePool,
            speaker: extractSpeaker(memory.content, memory.metadata),
          },
        ];
      });
    } catch (err) {
      memoryObservability.record('memory.fts.failed', {
        stage: 'term_sidecar',
        queryHash: hashForObservation(options.query),
        error: errorForObservation(err),
      });
      return [];
    }
  }

  private toSourceResults(
    results: Array<{ memoryId: string; distance: number }>,
    source: 'vector' | 'cosine',
    policy: MemoryAccessPolicy,
    sourcePool?: MemoryPool,
  ): SourceResult[] {
    const memories = this.loadMemoriesById(results.map((r) => r.memoryId));
    return results.flatMap((r) => {
      const memory = memories.get(r.memoryId);
      if (!memory || !matchesMemoryAccess(memory, policy)) return [];
      return {
        id: r.memoryId,
        content: memory.content,
        // Both 'vector' and 'cosine' inputs arrive as distance = 1 - similarity
        // (see callers), so recover the [0,1] similarity symmetrically. Previously
        // the 'cosine' branch returned the raw distance (1 - similarity), inverting
        // the score. rrfMerge ranks by list position so its output was unaffected,
        // but any reader of the pre-merge score (the expansion probe) saw it flipped.
        score: 1 - r.distance,
        source,
        scope: memory.scope,
        scopeKey: memory.scope_key,
        kind: memory.kind,
        createdAt: parseEpochMs(memory.created_at),
        sourcePool,
        speaker: extractSpeaker(memory.content, memory.metadata),
      };
    });
  }

  private expandByMemoryMetadata(
    merged: MergedResult[],
    policy: MemoryAccessPolicy,
    sourcePool?: MemoryPool,
  ): MergedResult[] {
    if (merged.length === 0) return merged;

    const byId = new Map(merged.map((result) => [result.id, result]));
    const additions: MergedResult[] = [];
    const addLimit = Math.max(12, merged.length * 2);

    const parents = this.loadMemoriesById(merged.map((result) => result.id));
    const childIdsByParent = new Map<string, string[]>();
    const allChildIds = new Set<string>();
    for (const result of merged) {
      const memory = parents.get(result.id);
      if (!memory?.metadata) continue;
      const childIds = childMemoryIdsFromMetadata(memory.metadata).filter((id) => !byId.has(id));
      if (childIds.length === 0) continue;
      childIdsByParent.set(result.id, childIds);
      for (const id of childIds) allChildIds.add(id);
    }
    if (allChildIds.size === 0) return merged;
    const children = this.loadMemoriesById([...allChildIds]);

    for (const result of merged) {
      const childIds = childIdsByParent.get(result.id);
      if (!childIds) continue;

      let addedForParent = 0;
      for (const childId of childIds) {
        if (byId.has(childId)) continue;
        const child = children.get(childId);
        if (!child || child.status !== 'active' || !matchesMemoryAccess(child, policy)) continue;
        const childResult: MergedResult = {
          id: child.id,
          content: child.content,
          // Monotone decay, always below the parent: the old 1.15x for the
          // first child made a derived neighbour outrank the memory that
          // actually matched the query.
          score: result.score * (0.95 - addedForParent * 0.05),
          source: 'metadata_expansion',
          scope: child.scope,
          scopeKey: child.scope_key,
          kind: child.kind,
          createdAt: parseEpochMs(child.created_at),
          sourcePool,
          speaker: extractSpeaker(child.content, child.metadata),
        };
        byId.set(child.id, childResult);
        additions.push(childResult);
        addedForParent++;
        if (additions.length >= addLimit || addedForParent >= 8) break;
      }
      if (additions.length >= addLimit) break;
    }

    return additions.length === 0 ? merged : [...merged, ...additions];
  }

  private legacyLikeSourceResults(
    options: RetrievalOptions,
    policy: MemoryAccessPolicy,
    sourcePool?: MemoryPool,
  ): SourceResult[] {
    const textScope = options.textScope ?? options.scope;
    const memories = this.memoryRepository.searchByContent(
      options.query,
      textScope,
      options.scopeKey,
    );
    return memories
      .filter((m) => matchesMemoryAccess(m, policy))
      .map((m) => ({
        id: m.id,
        content: m.content,
        score: 0.5,
        source: 'fts5' as const,
        scope: m.scope,
        scopeKey: m.scope_key,
        kind: m.kind,
        createdAt: parseEpochMs(m.created_at),
        sourcePool,
      }));
  }

  /**
   * Resolve search hits to memory rows in as few queries as possible.
   *
   * Every source search returns up to `prefilterLimit` ids, and one retrieval
   * runs each source per query variant per pool — calling findById per hit
   * multiplied into hundreds of synchronous statements for a single recall.
   */
  private loadMemoriesById(ids: string[]): Map<string, Memory> {
    const byId = new Map<string, Memory>();
    for (const memory of this.memoryRepository.findByIds(ids)) byId.set(memory.id, memory);
    return byId;
  }

  private enrichResults(merged: MergedResult[]): RetrievedMemory[] {
    const memories = this.loadMemoriesById(merged.map((m) => m.id));
    return merged.flatMap((m) => {
      const memory = memories.get(m.id);
      if (!memory) return [];
      // Lifecycle filter: only return active memories
      if (memory.status !== 'active') return [];
      return {
        id: m.id,
        content: memory.content || m.content,
        scope: memory.scope,
        scopeKey: memory.scope_key,
        kind: memory.kind,
        score: m.score,
        createdAt: parseEpochMs(memory.created_at),
        updatedAt: parseEpochMs(memory.updated_at),
        sourcePool: m.sourcePool,
      };
    });
  }

  private async getQueryEmbedding(query: string): Promise<Float32Array | undefined> {
    if (!this.embeddingClient) return undefined;
    if (!this.embeddingClient.isConfigured()) return undefined;
    const contentHash = hashContent(query, this.embeddingClient.model);

    // Check cache
    const cached = this.embeddingCacheRepo.get(contentHash);
    if (cached) return bufferToFloat32Array(cached.embedding);

    // Join an identical request already on the wire (three-pool fan-out), and
    // register this promise BEFORE awaiting it so the siblings in the same tick
    // can join. The `.finally` is attached once, on the shared promise, so the
    // map cannot be cleared by the first of several consumers.
    const inflight = this.embedInflight.get(contentHash);
    if (inflight) return inflight;

    const pending = this.fetchQueryEmbedding(query, contentHash).finally(() => {
      this.embedInflight.delete(contentHash);
    });
    this.embedInflight.set(contentHash, pending);
    return pending;
  }

  /** The actual API round-trip behind {@link getQueryEmbedding}. */
  private async fetchQueryEmbedding(
    query: string,
    contentHash: string,
  ): Promise<Float32Array | undefined> {
    if (!this.embeddingClient) return undefined;

    // Circuit breaker check
    if (this.embeddingBreaker && !this.embeddingBreaker.allow()) {
      return undefined; // breaker open → degrade to text-only search
    }

    // Call API with timeout
    try {
      const embedding = await withTimeout(
        this.embeddingClient.embedOne(query),
        this.queryEmbeddingTimeoutMs,
        'Embedding timeout',
      );
      // Success: record to breaker if we have one
      this.embeddingBreaker?.recordSuccess();

      // Store in cache. A sibling may have written the same row while this call
      // was on the wire (cache lookup happens before the in-flight map is
      // consulted only in the first tick), so the write is upsert-shaped: a
      // duplicate content_hash is the expected, harmless case.
      this.embeddingCacheRepo.set({
        content_hash: contentHash,
        embedding: Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength),
        model: this.embeddingClient.model,
        dimension: embedding.length,
        created_at: new Date().toISOString(),
      });
      return embedding;
    } catch (err) {
      // Failure: record to breaker
      this.embeddingBreaker?.recordFailure();
      memoryObservability.record('memory.embedding.failed', {
        queryHash: hashForObservation(query),
        error: errorForObservation(err),
      });
      return undefined;
    }
  }

  private async textFallback(
    options: RetrievalOptions,
    policy = policyFromRetrievalOptions(options),
  ): Promise<RetrievedMemory[]> {
    const { topK, minScore } = this.resolveDefaults(options);

    // 1. Query expansion: remove stopwords, build FTS5 query
    const expanded = expandQuery(options.query);
    const textScope = options.textScope ?? options.scope;
    const limit = this.prefilterLimit(topK);

    // 2. Same lane order as `ftsSearchWrapper`: jieba FTS → legacy FTS → LIKE.
    //    The degraded path used to start at the legacy (unicode61) index, so a
    //    breaker-open or embedding-less deployment lost jieba segmentation
    //    exactly where it matters most — Chinese recall with no vector lane to
    //    compensate. `ftsSearchJieba` already falls back to `ftsSearch` when
    //    jieba is unavailable, so this only ever adds recall.
    let ftsResults = ftsSearchJieba(this.db, options.query, limit, textScope, options.scopeKey);
    if (ftsResults.length === 0 && expanded.ftsQuery) {
      ftsResults = ftsSearch(this.db, expanded.ftsQuery, limit, textScope, options.scopeKey);
    }

    // 3. FTS5 no results → fallback to LIKE
    if (ftsResults.length === 0) {
      return this.legacyLikeSearch(options, policy);
    }

    // 4. Filter by minScore and map to RetrievedMemory
    const qualified = ftsResults.filter((r) => r.normalizedScore >= minScore);
    const memories = this.loadMemoriesById(qualified.map((r) => r.memoryId));
    const results: RetrievedMemory[] = [];
    for (const r of qualified) {
      const memory = memories.get(r.memoryId);
      if (!memory) continue;
      if (!matchesMemoryAccess(memory, policy)) continue;
      results.push({
        id: memory.id,
        content: memory.content,
        scope: memory.scope,
        scopeKey: memory.scope_key,
        kind: memory.kind,
        score: r.normalizedScore,
        createdAt: parseEpochMs(memory.created_at),
        updatedAt: parseEpochMs(memory.updated_at),
      });
    }

    return applyRecallCharBudget(results.slice(0, topK), this.recallConfig);
  }

  private legacyLikeSearch(
    options: RetrievalOptions,
    policy = policyFromRetrievalOptions(options),
  ): RetrievedMemory[] {
    const { topK, minScore } = this.resolveDefaults(options);
    const TEXT_FALLBACK_SCORE = 0.5;
    if (TEXT_FALLBACK_SCORE < minScore) return [];

    const textScope = options.textScope ?? options.scope;
    const memories = this.memoryRepository.searchByContent(
      options.query,
      textScope,
      options.scopeKey,
    );

    return applyRecallCharBudget(
      memories
        .filter((m) => matchesMemoryAccess(m, policy))
        .slice(0, topK)
        .map((m) => ({
          id: m.id,
          content: m.content,
          scope: m.scope,
          scopeKey: m.scope_key,
          kind: m.kind,
          score: TEXT_FALLBACK_SCORE,
          createdAt: parseEpochMs(m.created_at),
          updatedAt: parseEpochMs(m.updated_at),
        })),
      this.recallConfig,
    );
  }

  /**
   * List available scene documents (kind='scene' memories).
   */
  async listScenes(
    scope?: string,
  ): Promise<{ scopeKey: string; refPath: string; startDate: string; endDate: string }[]> {
    const scenes = this.memoryRepository.findByScopeKind(scope ?? 'user', 'scene');
    return scenes.map((s) => {
      let startDate = '';
      let endDate = '';
      try {
        const meta = s.metadata ? JSON.parse(s.metadata) : {};
        startDate = meta.startDate ?? '';
        endDate = meta.endDate ?? '';
      } catch {
        // ignore parse errors
      }
      return {
        scopeKey: s.scope_key,
        refPath: s.content,
        startDate,
        endDate,
      };
    });
  }

  private resolveDefaults(options: RetrievalOptions) {
    return {
      topK: options.topK ?? this.defaultTopK,
      minScore: options.minScore ?? this.defaultMinScore,
    };
  }

  private prefilterLimit(topK: number): number {
    return Math.max(topK * this.recallConfig.prefilterMultiplier, this.recallConfig.prefilterMin);
  }

  /**
   * Weight for the scope dimension of the agent pools (plan §8 S8).
   *
   * Only `scope: 'session'` rows are affected: a `user`/`project`/`global`
   * memory has no session to belong to, and the same-session summary keeps
   * today's weight so nothing about the current conversation is discounted.
   * A caller with no session key cannot make the comparison, so it — like
   * `crossSessionWeight: 1` — leaves every score untouched.
   */
  private sessionScopeWeight(result: RetrievedMemory, currentScopeKey?: string): number {
    const weight = this.recallConfig.crossSessionWeight;
    if (weight === 1 || currentScopeKey === undefined) return 1;
    if (result.scope !== 'session') return 1;
    if (result.scopeKey === currentScopeKey) return 1;
    return weight;
  }

  async retrieveGrouped(options: {
    query: string;
    agentId: string;
    topK?: number;
    minScore?: number;
    /**
     * `scope_key` of the session being recalled for.
     *
     * The pools below split by *agent*, not by session, so without this a
     * `scope: 'session'` summary written by any past session of the same agent
     * is a full-weight `current`-pool candidate for every later turn. Supplying
     * the key lets such a memory be told apart and re-weighted
     * (`crossSessionWeight`). Omitted means "this caller has no session" — the
     * recall tool on behalf of an agent — and then nothing is re-weighted,
     * because there is nothing to compare the row's `scope_key` against.
     */
    scopeKey?: string;
    /**
     * Extra access filter on the memory's own scope (§5.1 bot memory scope).
     *
     * Omitted by every caller without a bot: the agent pools are the only
     * dimension today. When set, only rows matching `scope`/`scopeKey` are
     * candidates in every pool — it narrows, never widens, and it is kept out of
     * the session-reweighting meaning of `scopeKey` above.
     */
    accessScope?: { scope: string; scopeKey?: string };
  }): Promise<RetrievedMemory[]> {
    // Short-TTL result cache — retrieveGrouped bypasses the per-pool query
    // cache, so repeated identical queries within the TTL window skip the
    // 3× (vector + FTS + term) synchronous scans entirely. The current
    // session is part of the key: the same query scores differently once
    // cross-session summaries are re-weighted.
    const normalizedQuery = options.query.replace(/\s+/g, ' ').trim().toLowerCase();
    const currentScopeKey = options.scopeKey;
    const groupedKey = `${normalizedQuery}::a=${options.agentId}::k=${options.topK ?? ''}::min=${options.minScore ?? ''}::s=${currentScopeKey ?? ''}${options.accessScope ? `::xs=${options.accessScope.scope}:${options.accessScope.scopeKey ?? ''}` : ''}`;
    const cachedGrouped = this.groupedCache.get(groupedKey);
    if (cachedGrouped) return cachedGrouped;

    const policy = agentAwareRecallPolicy({
      agentId: options.agentId,
      poolWeights: { current: 1.2, shared: 1.0, otherShared: 0.8 },
    });

    const topK = options.topK ?? this.defaultTopK;
    // Three pools, three full retrieval passes — and they cannot be collapsed
    // into one scan plus a post-hoc split.
    //
    // It is tempting: the pool is only a WHERE-clause narrowing plus a weight
    // multiplier on the returned score, and the weight IS applied after the
    // merge. But the merge is reciprocal-rank fusion, which ranks each source
    // list against ITSELF; fusing one union list and then weighting the results
    // gives a different ranking than weighting three pool-local lists before
    // fusion, and pool-local candidate narrowing removes rows that the union
    // would have ranked. So the cost that is safe to remove is the repeated
    // work INSIDE a pool (memoized candidate ids, bounded scans above), not the
    // per-pool pass itself.
    const pools: Array<{ pool: MemoryPool; weight: number }> = [
      { pool: 'current', weight: policy.poolWeights?.current ?? 1.2 },
      { pool: 'shared', weight: policy.poolWeights?.shared ?? 1.0 },
      { pool: 'other', weight: policy.poolWeights?.otherShared ?? 0.8 },
    ];

    const poolResults = await Promise.all(
      pools.map(async ({ pool, weight }) => {
        const access: MemoryAccessPolicy = {
          agentId: options.agentId,
          pool,
          includeShared: true,
          ...(options.accessScope ?? {}),
        };
        const results = await this.retrieveWithPolicy(
          {
            query: options.query,
            agentId: options.agentId,
            topK: Math.max(topK * 2, 6),
            minScore: options.minScore,
          },
          {
            access,
            includeTemporalDecay: true,
            activeOnly: true,
          },
          false,
          pool,
        );
        return results.map((result) => ({
          ...result,
          score: result.score * weight * this.sessionScopeWeight(result, currentScopeKey),
          sourcePool: pool,
        }));
      }),
    );

    const byId = new Map<string, RetrievedMemory>();
    for (const result of poolResults.flat()) {
      const existing = byId.get(result.id);
      if (!existing || result.score > existing.score) {
        byId.set(result.id, result);
      }
    }

    const merged = applyRecallCharBudget(
      Array.from(byId.values())
        .sort((a, b) => b.score - a.score)
        .slice(0, topK),
      this.recallConfig,
    );
    this.groupedCache.set(groupedKey, merged);
    return merged;
  }
}

function childMemoryIdsFromMetadata(metadataJson: string): string[] {
  let metadata: Record<string, unknown>;
  try {
    metadata = JSON.parse(metadataJson) as Record<string, unknown>;
  } catch {
    return [];
  }
  const childIds = readStringArray(metadata.childMemoryIds);
  const windowIds = readStringArray(metadata.windowMemoryIds);
  const centerId = typeof metadata.centerMemoryId === 'string' ? [metadata.centerMemoryId] : [];
  const windowTurnIds = readStringArray(metadata.windowTurnIds);
  return [...new Set([...centerId, ...childIds, ...windowIds, ...windowTurnIds])].slice(0, 24);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}
