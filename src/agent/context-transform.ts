/**
 * Context Transform
 *
 * Prunes old messages to keep the context window manageable.
 * Optionally auto-injects relevant memories before each LLM call
 * (controlled by MEMORY_AUTO_RECALL in .env).
 *
 * When enabled, uses the full hybrid retrieval pipeline (vector + FTS5 → RRF merge)
 * to search for memories semantically and by keyword. One embedding API call per
 * session when frequency is "first", or per LLM call when "every".
 *
 * Cache optimization: dynamic injections (date, memories, mermaid canvas) are
 * placed in separate content blocks AFTER the user's original text. This keeps
 * the user text as the cache boundary (for providers that support cache_control)
 * while the dynamic content lives outside the cached prefix.
 *
 * Persona is appended after the user text and other dynamic context so repeated
 * user-message prefixes stay stable while current preferences remain available.
 *
 * One optional per-turn block sits between the memory block and persona, OFF
 * unless its provider is supplied:
 *
 *   <recent_conversation> — up to 2 raw message excerpts for a recall-shaped
 *       query ("上次那个方案叫什么"), from conversation search. Conditional on
 *       intent: a turn that asks for new work never pays for it.
 *
 *   <notes_context> — up to 2 approved notes (title + summary, never the body)
 *       for the same kind of query, from the notes library
 *       (MyDocs/NOTES_LAYER_REVIEW_2026-11-02.md §4 U1). The review gate is what
 *       makes this block cheap to trust: every note in it was approved by a
 *       human. Its own ceiling is 400 tokens — smaller than the pool — because
 *       a note is a distilled answer and two of them are the whole point.
 *
 * It is budgeted (together with the memory block, the ≤800-token pool,
 * configurable through `injectionBudget`) and a no-op when its provider throws —
 * retrieval must never be a reason a turn fails.
 *
 * The pool is ONE budget, not independent budgets appended in a fixed
 * order: every provider is consulted, then a single ranking pass
 * (`allocateInjectionCandidates`) decides which entries fit. The blocks
 * themselves stay separate and keep their labels — they are what the model
 * reads — but a weak excerpt cannot take tokens a stronger one needed.
 * Cross-lane comparability is the whole difficulty: per-lane scores are not
 * numbers on one scale, so each in-tree provider normalises its relevance onto
 * the same BM25 curve before reporting it, and a provider that reports nothing
 * is ordered by position.
 *
 * Since plan §8 S5 the memory lane is in that same pool. `<memory_context>` was
 * the one injected block outside the per-turn budget — `RecallConfig`'s char
 * budgets defaulted to 0, so five recalled memories could add ~10k characters
 * to a turn that was documented as ≤400 tokens. It now competes for the pool
 * like the other two lanes and is reported in the same telemetry row.
 *
 * The pool and `RecallConfig`'s char caps are two layers over the same material,
 * and they must be read together: `maxTotalRecallChars` (2000) is the *retriever*
 * cap — it also bounds tool-call results, which have no per-turn pool — while
 * this pool is the final per-turn constraint. 2000 chars ≈ 1000 tokens by the
 * shared estimator, so on the injection path the pool always trims first; the
 * char cap only binds the tool lane. Raising one number without the other is
 * invisible: raise the pool and the retriever never returns more than 2000
 * chars; raise the char cap and the pool cuts it back down on the next line.
 */

import type { MemoryRetriever, RetrievedMemory } from '../memory/memory-retriever.js';
import { memoryObservability } from '../memory/observability.js';
import type { MermaidCanvas } from '../runtime-artifacts/mermaid-canvas.js';
import type { AutoCompressConfig } from '../app/types.js';
import {
  buildCompressionSummaryMessage,
  compressContext,
  estimateTokensCached,
  prewarmCompressionSummary,
  type CompressContextOutput,
} from './compress.js';
import { calibrationFactor, recordContextEstimate } from './token-calibration.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { estimateTokensForText } from '../shared/token-estimate.js';
import { extractPreferredName } from '../memory/persona-store.js';
import { isPromptInjection } from '../memory/memory-filter.js';
import {
  computePrefixFingerprint,
  consumeColdRebuild,
  noteMidTurnUnlocks,
  rememberPrefix,
} from './cache-head.js';
import { getPendingReflection } from './turn-counter.js';
import {
  CONTEXT_MESSAGE_GUARDRAIL,
  currentTurnStart,
  planTrim,
  resolveContextBudget,
} from './context-budget.js';
import { recordContextTurn } from './context-stats.js';
import { truncate } from '../shared/truncation.js';
import { neutralizePromptTags } from '../shared/prompt-boundary.js';
import { LRUCache } from 'lru-cache';
import type { Logger } from 'pino';
import { judgeContextCompactPrune } from '../judge/hooks/context-compact.js';
import { judgeMemoryInjection } from '../judge/decisions/memory-inject.js';
import { judgeInjectionExclusions, type InjectionJudgeCandidate } from './injection-judge.js';
import { getTurnTaskHint } from './agent-context.js';

/**
 * The date/time nudge for the turn. Model-facing, so it is English like the
 * assembled system prompt — it used to follow `uiLanguage`, which put a Chinese
 * block in an otherwise English prompt.
 */
function formatCurrentDatePrefix(granularity: 'minute' | 'day' = 'minute'): string {
  const now = new Date();
  const date = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  if (granularity === 'day') return `[Current date: ${date}]`;
  const time = now.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  return `[Current time: ${date} ${time}]`;
}

const TIME_SENSITIVE_PATTERNS = [
  /几点/,
  /现在.*时间/,
  /当前.*时间/,
  /多久后/,
  /多长时间/,
  /提醒/,
  /定时/,
  /闹钟/,
  /倒计时/,
  /今天.*剩/,
  /今天.*还有/,
  /今晚/,
  /明早|明天早上/,
  /上午|下午|中午|傍晚|凌晨/,
  /\b\d+\s*(分钟|小时|天|周|个月|秒)(后|以后|之后)?/,
  /\b(now|current time|what time|remind|reminder|schedule|timer|alarm|countdown)\b/i,
  /\bin\s+\d+\s*(minutes?|hours?|days?|weeks?|seconds?)\b/i,
  /\b(today|tonight|tomorrow morning|this evening)\b/i,
  /\b(am|pm)\b/i,
];

function getMessageText(content: string | any[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

function isTimeSensitiveRequest(text: string): boolean {
  return TIME_SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

const MEMORY_RELEVANT_PATTERNS = [
  /记忆|记住|回忆|偏好|persona|画像|上次|之前|历史|过去|删除.*记忆|改.*记忆|列.*记忆/i,
  /\b(memory|remember|preference|previous|history|persona)\b/i,
];

const CANVAS_RELEVANT_PATTERNS = [
  /任务|进度|步骤|执行|工具|状态|完成|失败|审批|删除|创建|修改|查看|列出/,
  /\b(task|progress|step|tool|status|done|failed|approve|delete|create|update|list)\b/i,
];

const STALE_CURRENT_TIME_MEMORY_PATTERNS = [
  /当前时间/,
  /当前对话时间/,
  /当前时间背景/,
  /时间设定为/,
  /current time/i,
];

const INJECTED_BLOCK_PREFIXES = [
  '[当前时间',
  '[当前日期',
  '[Current time',
  '[Current date',
  '---\nRelevant remembered information:',
  // Legacy Chinese labels: old transcripts may still carry them.
  '---\n[任务进度]',
  '---\n[任务画布]',
  '[当前用户画像',
  '[最新用户偏好',
  // Current English labels.
  '---\n[task progress]',
  '---\n[task canvas]',
  '[current user profile',
  '[latest preferences',
  // XML-wrapped injection blocks (pi-style structure)
  '<memory_context>',
  '<recent_conversation>',
  '<persona>',
  '<task_progress>',
  '<archived_tool_results>',
  '<unlocked_tools>',
];

/** How many unlocked tool names the trailing block spells out before "+N more". */
const MAX_UNLOCKED_TOOLS_IN_CONTEXT = 20;

// ── Session-scoped caches ───────────────────────────────────────────────────
// A fresh Agent + transformContext is created PER TURN on the channel hot path
// (see agent-service.ts), so closure-level caches never hit across turns —
// snapshot 'first' mode re-retrieved every turn and incremental compression
// lost its previous summary. These live at process level instead.
// All are bounded LRUs so a long-running gateway doesn't accumulate an entry
// per session forever. ALL keys are namespaced by agentId (nsSessionKey) so
// agents sharing a sessionKey never read each other's injected state.
//
// They are fields of ONE injectable object rather than thirteen module
// bindings: a test (or a second gateway in one process) builds an isolated
// instance with `createTurnContextState()` instead of inheriting whatever the
// previous test left behind. Production keeps the shared instance, which is
// what preserves the cross-turn behavior the hoisting exists for.

export interface InjectedOffer {
  memories: InjectionOfferItem[];
  messages: InjectionOfferItem[];
  notes: InjectionOfferItem[];
}

export interface PendingCompression {
  summary: string;
  cutPoint: number;
  lastMessageRef: unknown;
  at: number;
  /** Splice generation the prewarm ran against (see spliceGenerationBySession). */
  gen: number;
}

/**
 * Every cache the transform keeps across turns, in one injectable value.
 *
 * Field docs live on the factory below, next to the bound each cache is sized
 * with. `createTransformContext({ turnState })` accepts a private instance;
 * omitting it uses the shared one.
 */
export interface TurnContextState {
  deepseekMemorySignatureBySession: LRUCache<string, string>;
  deepseekCanvasSignatureBySession: LRUCache<string, string>;
  autoRecalledSessions: LRUCache<string, true>;
  injectedOfferBySession: LRUCache<string, InjectedOffer>;
  publishedInjectionScope: LRUCache<string, string>;
  snapshotMemoryCache: LRUCache<string, RetrievedMemory[]>;
  personaTextBySession: LRUCache<string, string>;
  pendingCompressionBySession: LRUCache<string, PendingCompression>;
  prewarmInFlightBySession: LRUCache<string, true>;
  lastCompressedIndexBySession: LRUCache<string, number>;
  lastCompressionSummaryBySession: LRUCache<string, string>;
  spliceGenerationBySession: LRUCache<string, number>;
  memoryInjectVerdictByTurn: LRUCache<string, readonly string[]>;
}

/** A fresh, empty state: no session has any cached entry yet. */
export function createTurnContextState(): TurnContextState {
  return {
    // Per-session cache signatures — bounded LRU so long-running gateways don't
    // accumulate an entry per session forever.
    deepseekMemorySignatureBySession: new LRUCache<string, string>({
      max: 2000,
      ttl: 1000 * 60 * 60 * 24,
    }),
    deepseekCanvasSignatureBySession: new LRUCache<string, string>({
      max: 2000,
      ttl: 1000 * 60 * 60 * 24,
    }),
    /** Sessions that already had classic auto-recall triggered ('first' mode). */
    autoRecalledSessions: new LRUCache<string, true>({ max: 2000 }),
    /**
     * What this session's last prompt build injected, per lane, for the reference
     * check (plan §6 K0 item 3, ②「是否被引用」).
     *
     * The transform's per-invocation state dies before the model's next tool call
     * runs, so the offer has to be published somewhere the caller can read it: one
     * entry per build, replaced on the next build, with a short TTL and
     * consume-on-hit (an id is credited to the build that offered it, once, and a
     * stale offer is dropped rather than handed to a later turn).
     *
     * Bounded four ways, because this lives as long as the process does: one LRU
     * entry per session (`max`), a 15-minute TTL, each lane's array capped by that
     * lane's item cap at build time, and at most two ≤60-character evidence
     * fragments per item (see `referenceFragments`) — ~1 KB per session, never a
     * copy of the injected text.
     */
    injectedOfferBySession: new LRUCache<string, InjectedOffer>({
      max: 2000,
      ttl: 15 * 60_000,
    }),
    /**
     * The scope key each session's last build published under.
     *
     * The turn-end reader (`readInjectionReferences`) is called from agent-service,
     * which knows the session but not the effective agent id — the factory derives
     * that from the resolved agent config, and `options.agentId` is unset on the
     * ordinary IM path. Rather than guess, the build records the key it used and the
     * reader resolves through it. Same bounds as the registry it points into.
     */
    publishedInjectionScope: new LRUCache<string, string>({
      max: 2000,
      ttl: 15 * 60_000,
    }),
    /** Snapshot-mode memory retrieval results, keyed by agentId:session. */
    snapshotMemoryCache: new LRUCache<string, RetrievedMemory[]>({
      max: 500,
      ttl: 10 * 60_000,
    }),
    personaTextBySession: new LRUCache<string, string>({ max: 2000 }),
    /**
     * Pre-warmed compression summaries ("compute early, use later", review P3).
     *
     * When the calibrated estimate enters the band just under the trigger, the
     * (multi-second) aux-LLM summary is generated in the background and parked
     * here; when the real threshold crosses, the pending summary is consumed
     * instead of paying the LLM latency on the hot path. The trigger threshold and
     * its timing are unchanged — only the latency of the compressing build moves.
     *
     * Validity is an IDENTITY check, not a re-measurement: `lastMessageRef` is the
     * transcript message object at `cutPoint - 1` when the prewarm ran, and a
     * pending summary is trusted only while `transcript[cutPoint - 1] ===
     * lastMessageRef` (message objects are immutable once in the transcript, see
     * compress.ts's memo note — so identity is proof the prefix is unchanged).
     */
    pendingCompressionBySession: new LRUCache<string, PendingCompression>({
      max: 500,
      ttl: 30 * 60_000,
    }),
    /** Sessions with a prewarm in flight; a real trigger during one goes sync. */
    prewarmInFlightBySession: new LRUCache<string, true>({
      max: 500,
      ttl: 5 * 60_000,
    }),
    /** v9: last compressed index + summary per session for incremental updates. */
    lastCompressedIndexBySession: new LRUCache<string, number>({ max: 500 }),
    lastCompressionSummaryBySession: new LRUCache<string, string>({ max: 500 }),
    /**
     * The pending prewarm summary band (`review 2026-12-07 #P3`). Gen protects
     * against an ABA-shaped race: a prewarm in flight while a synchronous splice
     * rewrites the transcript would land a pending keyed to the OLD transcript;
     * the identity anchor can coincidentally still hold (a judged prune keeps
     * message objects), so every splice bumps the session's generation and a
     * pending from an earlier generation is never consumed.
     */
    spliceGenerationBySession: new LRUCache<string, number>({ max: 500 }),
    /**
     * `memory.inject` verdicts, keyed by build scope AND the turn's own text.
     *
     * Without this, a tool-using turn asks the judge once per prompt build for the
     * same (request, candidates) pair. With the session key alone it would be worse
     * than that: snapshot mode `first` serves one retrieved set for the whole
     * session, so a session-keyed verdict would freeze the FIRST turn's exclusions
     * onto every later turn — a memory dropped for being off-topic at 10:00 would
     * stay dropped at 11:00 when it is the point. Keying on the request text makes
     * the verdict a property of the pair being judged, which is the only thing a
     * cached verdict is allowed to be.
     */
    memoryInjectVerdictByTurn: new LRUCache<string, readonly string[]>({
      max: 500,
      ttl: 10 * 60_000,
    }),
  };
}

/** The process-wide state every caller shares unless it injects its own. */
const sharedTurnContextState = createTurnContextState();

/** Every transcript rewrite invalidates pendings parked against the old shape. */
function bumpSpliceGeneration(state: TurnContextState, nsSessionKey: string): void {
  state.spliceGenerationBySession.set(
    nsSessionKey,
    (state.spliceGenerationBySession.get(nsSessionKey) ?? 0) + 1,
  );
  state.pendingCompressionBySession.delete(nsSessionKey);
}

/**
 * Fire-and-forget compression prewarm (review P3).
 *
 * Runs entirely outside the request path: on success the summary is parked in
 * `pendingCompressionBySession` for the real trigger to consume; on failure
 * nothing is stored and the real trigger compresses synchronously as before.
 * The judged prune is deliberately NOT run here — it is a real-trigger
 * decision. The terminal `.catch` is the repo's floating-promise discipline:
 * a failure, even one thrown by the logger itself, must never become an
 * unhandled rejection and take the gateway down.
 */
function startCompressionPrewarm(input: {
  state: TurnContextState;
  nsSessionKey: string;
  sessionKey: string;
  /** Splice generation captured AT START: a summary that lands after a
   *  rewrite must carry the generation it was computed against, or a late
   *  landing would adopt the new generation and pass the freshness check
   *  while describing a transcript region that no longer exists. */
  gen: number;
  messages: any[];
  messageWindow: number;
  reserveTokens: number;
  keepRecentTokens: number;
  mainModelRef: string;
  globalFallbackRefs: string[];
  compressModelRef?: string;
  compressFallbackRefs?: string[];
  apiKeys: Record<string, string>;
  baseUrls: Record<string, string>;
  baseUrl?: string;
  previousSummary?: string;
  logger?: Pick<Logger, 'debug' | 'warn' | 'info'>;
}): void {
  input.state.prewarmInFlightBySession.set(input.nsSessionKey, true);
  const run = async (): Promise<void> => {
    try {
      const prewarmed = await prewarmCompressionSummary({
        // contextWindow is part of the shared input shape but unused by the
        // prewarm — there is no trigger check to size.
        contextWindow: input.messageWindow,
        messages: input.messages,
        settings: {
          reserveTokens: input.reserveTokens,
          keepRecentTokens: input.keepRecentTokens,
        },
        sessionKey: input.sessionKey,
        mainModelRef: input.mainModelRef,
        globalFallbackRefs: input.globalFallbackRefs,
        compressModelRef: input.compressModelRef,
        compressFallbackRefs: input.compressFallbackRefs,
        apiKeys: input.apiKeys,
        baseUrls: input.baseUrls,
        baseUrl: input.baseUrl,
        previousSummary: input.previousSummary,
        logger: input.logger,
      });
      if (prewarmed) {
        input.state.pendingCompressionBySession.set(input.nsSessionKey, {
          summary: prewarmed.summary,
          cutPoint: prewarmed.cutPoint,
          lastMessageRef: prewarmed.lastMessage,
          at: Date.now(),
          gen: input.gen,
        });
        input.logger?.debug(
          { sessionKey: input.sessionKey, cutPoint: prewarmed.cutPoint },
          'Compression summary prewarmed — the trigger will consume it without an LLM call',
        );
      }
    } catch (err) {
      input.logger?.warn(
        { sessionKey: input.sessionKey, err: err instanceof Error ? err.message : String(err) },
        'Compression prewarm failed — the real trigger will compress synchronously',
      );
    } finally {
      input.state.prewarmInFlightBySession.delete(input.nsSessionKey);
    }
  };
  run().catch((err) => {
    input.logger?.warn(
      { sessionKey: input.sessionKey, err: err instanceof Error ? err.message : String(err) },
      'Compression prewarm task failed unexpectedly',
    );
  });
}

/**
 * Archive the messages a hard-truncation fallback dropped (review P12), so the
 * loss is recoverable by a human or a later retry instead of permanent. A
 * write failure must never fail the turn — the truncation itself already
 * happened; the worst case here is an unrecoverable fallback, which is exactly
 * today's behavior.
 */
async function archiveTruncatedFallback(input: {
  sessionKey: string;
  sessionDirPath: string;
  truncatedMessages: any[];
  logger?: Pick<Logger, 'debug' | 'warn' | 'info'>;
}): Promise<string | null> {
  try {
    const path = `${input.sessionDirPath}/compress-fallback-${Date.now()}.json`;
    await mkdir(input.sessionDirPath, { recursive: true });
    await writeFile(path, JSON.stringify(input.truncatedMessages, null, 2), 'utf8');
    return path;
  } catch (err) {
    input.logger?.warn(
      { sessionKey: input.sessionKey, err: err instanceof Error ? err.message : String(err) },
      'Truncated-context archival failed — the fallback truncation stays unrecoverable',
    );
    return null;
  }
}

// ── Reference tracking: what "an injected item was used" means ──────────────

/**
 * One injected item as the reference check sees it: the id the telemetry names,
 * and the literal fragments of the text that reached the prompt.
 *
 * Fragments are extracted at build time from the item's own text (memory
 * content, excerpt) rather than from the rendered block, so the block's headers
 * — date, channel, `user:` — never become evidence. A lane whose reference is an
 * exact id rather than text would carry none.
 */
interface InjectionOfferItem {
  id: string;
  /** Normalised evidence fragments, compared against the normalised answer. */
  fragments: string[];
}

/**
 * Minimum length of a fragment that may be called evidence of use, measured
 * after normalisation.
 *
 * Below this a match is a coincidence: "用户", "the user", "ok", "TypeScript"
 * all appear in answers for reasons unrelated to what was injected. Every
 * fragment that clears the floor is also a whole clause (the extractor splits on
 * punctuation), which is what makes a literal substring match evidence rather
 * than a guess.
 */
const REFERENCE_FRAGMENT_MIN_CHARS = 6;

/** Longest fragment kept: an answer quoting a phrase quotes its head, not 200 characters of it. */
const REFERENCE_FRAGMENT_MAX_CHARS = 60;

/** Fragments kept per item, longest first. */
const REFERENCE_FRAGMENTS_PER_ITEM = 2;

/** Offers examined per lane at turn end — a build caps at 5/2, this is the belt. */
const REFERENCE_MAX_ITEMS_PER_LANE = 8;

/**
 * Answer characters scanned at turn end.
 *
 * A hit test does not need the whole reply: a fragment quoted 20 KB into an
 * answer is worth less than the cost of scanning every enormous answer the
 * gateway ever produces, and the cap keeps the scan O(1) in reply length.
 */
const REFERENCE_MAX_ANSWER_CHARS = 20_000;

/**
 * `toolName` recorded when the answer text, not a tool call, proved the
 * reference. The payload's field names the consumer that acted on the offer;
 * the memory and message lanes have no tool to name, so it names the consumer.
 */
const ANSWER_REFERENCE_CONSUMER = 'assistant_message';

/**
 * Normalise text for the reference check — case-folded, inner whitespace
 * collapsed, trimmed.
 *
 * The fragment extracted at build time and the answer scanned at turn end go
 * through this same function, for the reason the id matcher trims both sides
 * before comparing: two normalisations would mean a fragment that exists
 * verbatim in the answer is not found, and the miss would be invisible.
 */
function normalizeReferenceText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The fragments of `text` that could prove it was read.
 *
 * Clauses, not words: the text is split on sentence/clause punctuation and
 * newlines and only pieces long enough to be distinctive survive, longest
 * first. A word ("Excel") is a topic the memory and the answer can share with
 * no causal link; "批量替换用的是 python" is a statement that can only come from
 * the injected text. The rule is therefore deliberately lossy — a memory the
 * answer paraphrases is *not* counted — because a false "it was used" makes the
 * metric a lie, while a missing datapoint only costs a datapoint.
 *
 * Known residual risk: punctuation and spacing must match, so an answer that
 * re-punctuates a quoted clause is missed; and a clause of ≥6 characters that a
 * task answer cannot avoid (a product name, a file path) can match without the
 * model having read the injection.
 */
function referenceFragments(text: string | undefined): string[] {
  if (!text) return [];
  return normalizeReferenceText(text)
    .split(/[。；;，,、!！?？.:：\n\r]+/)
    .map((fragment) => fragment.trim().slice(0, REFERENCE_FRAGMENT_MAX_CHARS))
    .filter((fragment) => isStatementFragment(fragment))
    .sort((a, b) => b.length - a.length)
    .slice(0, REFERENCE_FRAGMENTS_PER_ITEM);
}

/**
 * Is this clause more than a term?
 *
 * Both tests are about the same thing from two directions: a fragment has to be
 * a statement. Unspaced scripts say that with length alone ("不要长篇大论" is
 * six characters of clause), while a space-separated script needs at least two
 * words in it — a lone `TypeScript` is a topic the answer may name for its own
 * reasons, and crediting a memory for it would be a false positive.
 */
function isStatementFragment(fragment: string): boolean {
  if (fragment.length < REFERENCE_FRAGMENT_MIN_CHARS) return false;
  if (/\p{Script=Han}/u.test(fragment)) return (fragment.match(/\p{L}/gu) ?? []).length >= 3;
  return fragment.split(' ').filter((word) => word !== '').length >= 2;
}
function isMemoryRelevantRequest(text: string): boolean {
  return MEMORY_RELEVANT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The per-session cache namespace, used by the module-level caches above and by
 * `recordInjectionReference` — both sides of the reference check must derive the
 * same key or the offer is never matched.
 */
function injectionScopeKey(agentId: string | undefined, sessionKey: string | undefined): string {
  return `${agentId ?? '*'}:${sessionKey || 'default'}`;
}

function isCanvasRelevantRequest(text: string): boolean {
  return CANVAS_RELEVANT_PATTERNS.some((pattern) => pattern.test(text));
}

function allowsHistoricalTimeMemory(text: string): boolean {
  return /上次|之前|历史|过去|记录|回忆|以前|问过|previous|history|past/i.test(text);
}

function isStaleCurrentTimeMemory(content: string): boolean {
  return STALE_CURRENT_TIME_MEMORY_PATTERNS.some((pattern) => pattern.test(content));
}

function getUserQueryText(content: string | any[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => {
      if (b?.type !== 'text' || typeof b.text !== 'string') return false;
      // Structured marker first — injection sites tag their blocks with
      // `injected: true`, which cannot false-positive on user text.
      if (b.injected === true) return false;
      // Prefix fallback for blocks from sources without the marker.
      const text = b.text.trimStart();
      return !INJECTED_BLOCK_PREFIXES.some((prefix) => text.startsWith(prefix));
    })
    .map((b: any) => b.text)
    .join('\n');
}

/**
 * Check whether a memory content contains a preferred-name expression.
 * These memories are stale by definition: the persona already provides
 * the authoritative current name, so injecting old name preferences
 * only confuses the LLM.
 */
function containsPreferredNameExpression(content: string): boolean {
  return extractPreferredName(content) !== null;
}

/**
 * The memories that actually reach the block, best-first.
 *
 * Split from the formatting because the per-turn injection event records which
 * memories were injected (plan §6 K0 item 3), and an id is not recoverable from
 * a formatted line.
 */
function selectMemoryEntries(memories: RetrievedMemory[], query: string): RetrievedMemory[] {
  const allowStaleTime = allowsHistoricalTimeMemory(query);
  return (
    memories
      .filter((m) => m.content?.trim())
      .filter((m) => allowStaleTime || !isStaleCurrentTimeMemory(m.content))
      .filter((m) => !containsPreferredNameExpression(m.content))
      // Read-path injection gate (L1): recalled content is untrusted — it may
      // predate the write-side filter or have bypassed it via non-tool writes
      // (summarizer, offload, dream cycle). Never let it override instructions.
      .filter((m) => !isPromptInjection(m.content))
      .slice(0, 5)
  );
}

function buildMemoryLines(memories: RetrievedMemory[]): string[] {
  return memories.map((m) => neutralizePromptTags(`- ${m.content}`));
}

/**
 * What the memory lane offers this build, or `null` when the recalled set is
 * empty after the read-side filters.
 *
 * Retrieval and admission are two steps since plan §8 S5: this produces the
 * entries, `allocateInjectionCandidates` decides how many of them fit the
 * per-turn pool the other two lanes also spend from.
 */
function memoryLaneCandidates(
  memories: RetrievedMemory[],
  query: string,
): { candidates: InjectionCandidate[]; signature: string } | null {
  const entries = selectMemoryEntries(memories, query);
  const lines = buildMemoryLines(entries);
  if (lines.length === 0) return null;
  return {
    candidates: entries.map((memory, rank) => ({
      lane: 'memories' as const,
      rank,
      // No `score`: `RetrievedMemory.score` is an RRF value (~1/61) scaled by a
      // pool weight, a magnitude with nothing to do with the (0,1] BM25 curve
      // the other two lanes normalise onto. Reporting it would make this lane
      // lose every comparison; reporting nothing orders it by position, which
      // is the honest reading of "the retriever ranked these".
      text: lines[rank],
      ids: [memory.id],
      referenceText: memory.content,
      pool: memory.sourcePool,
    })),
    // The full block, before the pool drops anything: only the DeepSeek cache
    // signature reads it, and it has to be the same text next build.
    signature: renderInjectedBlock('memories', lines)!,
  };
}

/**
 * `memory.inject` (action #2): ask the judge which ranked memories this turn
 * cannot use, and return the lane without them.
 *
 * Scope is exclusion only. The candidates arrive already ranked by the
 * retriever (`memoryLaneCandidates` preserves its order), the survivors stay in
 * that order, and every structural guarantee — never judge the `current` pool,
 * never drop more than half, hard time budget, never throw — lives in
 * `judgeInjectionExclusions`. This function is the glue: it names the per-turn
 * cache key (see `memoryInjectVerdictByTurn`), maps a lane candidate to the
 * (id, pool, digest) the judge reads, and reports how long the judgement took
 * so the lane's telemetry keeps telling the truth about what it cost.
 *
 * Off by construction: without a judge accessor `judgeMemoryInjection` finds no
 * engine, returns no exclusions, and the lane is returned untouched.
 */
async function excludeUnrelatedMemories(input: {
  state: TurnContextState;
  request: string;
  candidates: InjectionCandidate[];
  /** Session-scoped prefix of the verdict cache key. */
  scopeKey: string;
  judgeGet?: () => import('../judge/engine.js').JudgeEngine | undefined;
  sessionId?: string;
  logger?: Pick<Logger, 'debug' | 'warn'>;
}): Promise<{ kept: InjectionCandidate[]; judgedMs: number }> {
  const started = performance.now();
  const candidates = input.candidates;
  const judged: InjectionJudgeCandidate[] = candidates
    .filter((candidate) => candidate.lane === 'memories')
    .map((candidate) => ({
      id: candidate.ids[0] ?? '',
      pool: candidate.pool,
      digest: candidate.referenceText ?? candidate.text,
    }));

  const cacheKey = `${input.scopeKey}\u0000${input.request}`;
  let excluded = input.state.memoryInjectVerdictByTurn.get(cacheKey);
  if (excluded === undefined) {
    const result = await judgeInjectionExclusions({
      request: input.request,
      candidates: judged,
      classify: (judgement) =>
        judgeMemoryInjection({
          request: judgement.request,
          candidates: judgement.candidates,
          signal: judgement.signal,
          judgeGet: input.judgeGet,
          sessionId: input.sessionId,
        }),
      logger: input.logger,
    });
    // A real answer is worth reusing for the rest of the turn; "nobody looked"
    // is not (the mode may be turned on between two builds of the same turn).
    excluded = result.excludedIds;
    if (result.answered) input.state.memoryInjectVerdictByTurn.set(cacheKey, excluded);
  }

  if (excluded.length === 0) return { kept: candidates, judgedMs: performance.now() - started };
  const dropped = new Set(excluded);
  return {
    kept: candidates.filter((candidate) => !dropped.has(candidate.ids[0] ?? '')),
    judgedMs: performance.now() - started,
  };
}

/**
 * One message excerpt for the `<recent_conversation>` block.
 *
 * Structured, not pre-formatted: the transform renders the date, collapses
 * whitespace, neutralises prompt tags and enforces the budget, so a provider
 * cannot spend more of the context window than the cap allows.
 */
export interface EpisodicContextItem {
  /** Epoch milliseconds — rendered as `YYYY-MM-DD` by the transform. */
  createdAt: number;
  /** Owning session's title, if it has one. */
  sessionTitle?: string | null;
  /** Channel id as stored (`feishu`, `webui`, …). */
  channel?: string | null;
  role: string;
  /** Already windowed around the match by the caller (`conversation-search`). */
  excerpt: string;
  /**
   * Relevance in (0, 1], best first, when the caller can report one (the real
   * provider passes `ConversationSearchHit.score`, already normalised BM25).
   *
   * Optional because a provider that only knows an order is still useful: the
   * transform then ranks the entry by its position in the returned list.
   */
  score?: number;
  /**
   * `messages.id` of the hit this excerpt came from, when the caller knows it.
   *
   * Optional and only ever recorded — no caller renders it, but without it the
   * per-turn injection event can say "two excerpts" and not which two, which is
   * exactly the comparison the injection telemetry exists for.
   */
  messageId?: string;
}

/**
 * One approved note offered to the `<notes_context>` block.
 *
 * Title and summary only, and the omission is the design: the reviewer approved
 * the summary as the reusable one-liner, `body` is what `notes_search` exists
 * for, and a model reading two full bodies to answer one back-reference spends
 * the turn's context on the notes it is not going to use.
 */
export interface NotesContextItem {
  id: string;
  title: string;
  summary: string;
}

/**
 * What the notes lane returns for one turn.
 *
 * `mode` is not decoration. A back-reference usually leaves no searchable words
 * of its own (「还记得吗」, 「上次那个」), so the lane falls back to the notes that
 * were updated most recently — and a model handed that list under the same header
 * as a real match will answer from it. The block therefore says which of the two
 * it is, in words, because the difference is invisible in the entries.
 */
export interface NotesContextOffer {
  /** `matched` — the query's own words found these; `recent` — newest approved notes. */
  mode: 'matched' | 'recent';
  items: NotesContextItem[];
}

// ── Per-turn injection budget (plan §4 principle 5 / §6 G4, §6 K5 item 4) ───
// The whole automatic injection may add ≤800 tokens per turn, as ONE pool
// allocated by one ranking pass; the lanes' item and line caps are what bound
// each block. The numbers stay configuration
// (`TransformOptions.injectionBudget`) — the constants below are the defaults.
//
// 800, not the plan's original 400: by the shared estimator (CJK ≈ 2 chars/token)
// one `maxCharsPerMemory`-sized memory is ~400 tokens on its own, so a 400 pool
// was exactly "one full memory and nothing else" — the episodic lane (2 × 200
// chars ≈ 200 tokens) and the block headers could never coexist with the
// memory the ranker had already decided was the most relevant thing in the
// turn. 800 is the size at which everything the lane caps allow actually fits:
// one full memory + the full episodic lane + headers. The pool is a ceiling,
// not a target — raising it only admits material the ranking pass found.
const INJECTION_BLOCK_TOKEN_BUDGET = 800;
const EPISODIC_MAX_ITEMS = 2;
/** Plan K1-4: "≤2 条片段 × ≤200 字". */
const EPISODIC_EXCERPT_MAX_CHARS = 200;
/** Header (date · channel · title) is metadata, not content — keep it short. */
const INJECTION_HEADER_MAX_CHARS = 60;
/**
 * Notes per turn, and the notes lane's own ceiling inside the pool.
 *
 * 400 tokens for at most 2 × (80-char title + 200-char summary) plus the framing
 * line: a note is already distilled prose, so two of them are what answers a
 * back-reference, and the pool's remaining ~400 stays available to the other two
 * lanes. The line cap is per entry, so one long note cannot take the whole lane.
 */
const NOTES_MAX_ITEMS = 2;
const NOTES_BLOCK_TOKEN_BUDGET = 400;
const NOTES_TITLE_MAX_CHARS = 80;
const NOTES_SUMMARY_MAX_CHARS = 200;

/**
 * The framing line each `<notes_context>` mode opens with.
 *
 * It exists because the entries themselves cannot tell a match from a fallback,
 * and a model that reads "recent" as "relevant" answers a question about last
 * week's script with this afternoon's unrelated note.
 */
const NOTES_BLOCK_HEADER: Record<NotesContextOffer['mode'], string> = {
  matched: 'Approved notes relevant to this message:',
  recent:
    'No searchable words in this message: these are the most recently updated approved notes (pinned ones first), not search results. Use one only if it actually answers the question.',
};

/**
 * Token budgets for the injected blocks, as configuration rather than
 * constants: `totalTokens` is the ≤800-token ceiling for every block together
 * (see `INJECTION_BLOCK_TOKEN_BUDGET` for why 800), and the per-lane ceilings
 * are optional — left unset, a lane may use the whole pool, which is the point
 * of K5-4 (the pool follows relevance, not a fixed split). Set a lane ceiling
 * to reserve the other lanes' share.
 */
export interface InjectionBudgetConfig {
  /** Ceiling for every injected block together, in tokens. */
  totalTokens?: number;
  /** Optional ceiling for the memory block alone. */
  memoryTokens?: number;
  /** Optional ceiling for the episodic block alone. */
  episodicTokens?: number;
  /** Episodic entries per turn (the provider may return more; the tail is cut). */
  episodicMaxItems?: number;
  /** Optional ceiling for the notes block alone. */
  notesTokens?: number;
  /** Notes per turn (the provider may return more; the tail is cut). */
  notesMaxItems?: number;
}

interface ResolvedInjectionBudget {
  totalTokens: number;
  memoryTokens?: number;
  episodicTokens?: number;
  episodicMaxItems: number;
  notesTokens?: number;
  notesMaxItems: number;
}

function resolveInjectionBudget(config?: InjectionBudgetConfig): ResolvedInjectionBudget {
  return {
    totalTokens: config?.totalTokens ?? INJECTION_BLOCK_TOKEN_BUDGET,
    memoryTokens: config?.memoryTokens,
    episodicTokens: config?.episodicTokens,
    episodicMaxItems: config?.episodicMaxItems ?? EPISODIC_MAX_ITEMS,
    notesTokens: config?.notesTokens ?? NOTES_BLOCK_TOKEN_BUDGET,
    notesMaxItems: config?.notesMaxItems ?? NOTES_MAX_ITEMS,
  };
}

export interface TransformOptions {
  /** Maximum number of messages to retain (default: 100). */
  maxMessages?: number;
  /** Optional system prompt (reserved for future use). */
  systemPrompt?: string;
  /** Per-turn voice reply-style block (voice turns only); rendered into the trailing block. */
  voiceReplyProvider?: () => string | undefined;
  /** Memory retriever for auto-recall. Required when autoRecall is true. */
  memoryRetriever?: MemoryRetriever;
  /** When true, inject relevant memories via hybrid search (vector + FTS5). */
  autoRecall?: boolean;
  /**
   * Auto-recall frequency:
   *   "first" — only on the first message of a session (default, one embedding call)
   *   "every" — before every LLM call (one embedding call per message)
   */
  autoRecallFrequency?: 'first' | 'every';
  /**
   * UI language for current date injection (e.g. "zh-CN", "en").
   * When set, the current date is prepended to each user message so the LLM
   * always knows today's date, even if the Agent was created in a prior session.
   */
  /** Inject the current date/time block (model-facing, English). */
  injectDate?: boolean;
  /** Session key for scoped memory retrieval. */
  sessionKey?: string;
  /**
   * Cross-turn caches to use. Defaults to the shared process state; a test
   * passes `createTurnContextState()` so it starts from an empty one.
   */
  turnState?: TurnContextState;
  /**
   * Agent ID for agent-scoped snapshot memory injection (V2).
   * When set, uses retrieveGrouped with 3-pool retrieval (current/shared/other)
   * instead of the classic single-pool retrieve.
   */
  agentId?: string;
  /**
   * Snapshot memory injection mode (V2):
   *   "first" — retrieve once per session via retrieveGrouped and cache the result (default)
   *   "every" — retrieve before every LLM call via retrieveGrouped
   *   "off"   — disable snapshot injection
   * When unset, derives from autoRecallFrequency ('every' → 'every', otherwise 'first').
   */
  snapshotMode?: 'first' | 'every' | 'off';
  /** Config for tool result offloading index injection. */
  offloadConfig?: { enabled: boolean; maxRefsInContext: number; preserveInMessages?: number };
  /** OffloadStore instance for reading offloaded records. */
  offloadStore?: import('../runtime-artifacts/offload-store.js').OffloadStore;
  /**
   * The model's window and output reservation, used to size the conversation
   * budget. Independent of auto-compression: the trim needs the window even
   * when compression is off, or the budget would fall back to a constant while
   * the provider's real limit goes unread.
   */
  modelWindow?: {
    contextWindow?: number;
    maxOutputTokens?: number;
  };
  /** v9: Auto context compression config (pi-style). */
  compressConfig?: {
    config: AutoCompressConfig;
    contextWindow: number;
    mainModelRef: string;
    globalFallbackRefs: string[];
    compressModelRef?: string;
    compressFallbackRefs?: string[];
    apiKeys: Record<string, string>;
    baseUrls: Record<string, string>;
    baseUrl?: string;
  };
  /** Optional dynamic persona context. Prepended so current preferences override stale context. */
  personaContextProvider?: () => string;
  /**
   * Bot-layer memory scope (MyDocs/BOT_FEATURE_PLAN.md §5.1): a chat bound to a
   * bot recalls *that bot's* memories (`memory_scope: "bot:dev"`) instead of the
   * shared user pool. `scope`/`scopeKey` are the two halves of that string.
   *
   * Absent (no bot, or the layer is off) leaves both recall paths byte-identical
   * to the pre-bot behaviour — the option is pure narrowing when it is present.
   */
  memoryScope?: { scope: string; scopeKey?: string };
  /**
   * Optional episodic provider (plan §6 K1-4): raw conversation excerpts for a
   * recall-shaped query, best first. Receives the turn's user text — the search
   * needs the query, unlike the persona provider.
   *
   * The transform owns the block (`<recent_conversation>`), the 2-item cap and
   * the token budget; the provider owns retrieval and any turn-level gating it
   * wants (e.g. `conversationSearch.enabled`). Returning `[]`/`undefined` means
   * "nothing relevant", not an error. Undefined provider = no block, exactly as
   * before this option existed.
   */
  episodicContextProvider?: (query: string) => EpisodicContextItem[] | undefined;
  /**
   * Optional notes provider (review §4 U1): approved notes for a back-reference
   * turn, best first. Receives the turn's user text.
   *
   * The transform owns the block (`<notes_context>`), the 2-item cap, the 400-token
   * lane ceiling and the mode line; the provider owns retrieval and any turn-level
   * gating it wants (e.g. `notes.enabled`). Returning `[]`/`undefined` means
   * "nothing to offer", not an error. Undefined provider = no block — the notes
   * layer is off, or its service was never constructed.
   */
  notesContextProvider?: (query: string) => NotesContextOffer | undefined;
  /**
   * Token budgets for the injected blocks. Defaults to 800 tokens shared by all
   * of them, with each lane bounded by its item and line caps.
   */
  injectionBudget?: InjectionBudgetConfig;
  /**
   * Optional provider that returns a system-reminder string when a Desktop Bridge
   * is active for the current session. Injected into the context so the LLM knows
   * it can access the user's local files and shell.
   */
  desktopBridgeReminderProvider?: (sessionKey?: string) => string | undefined;
  /**
   * Optional per-turn reinforcement text (skill compliance): rendered into the
   * trailing block instead of the system prompt. Trailing is the only
   * cache-safe channel for per-turn content — the head must stay byte-stable
   * (see the trailingBlocks note in the transform body).
   */
  reinforcementProvider?: () => string | undefined;
  /**
   * A/B (review 2026-12-07): the ACTIVE skill's prompt layers, rendered into
   * the trailing block instead of the system prompt when
   * `tools.systemPromptSkillLayerPlacement` is 'trailing'. Rendered FIRST in
   * the trailing block — it is the turn's task instruction, ahead of the date
   * and injected context. The caller owns per-turn identity (channel/WebUI
   * turns rebuild the Agent, so the closure is always this turn's skill).
   */
  skillLayersProvider?: () => string | undefined;
  /** Config for Mermaid canvas task graph injection. */
  mermaidCanvasConfig?: {
    enabled: boolean;
    injectFormat: 'summary' | 'full';
    maxNodesInContext: number;
  };
  /** MermaidCanvas instance for tracking tool execution progress. */
  mermaidCanvas?: MermaidCanvas;
  /** Optional logger for context-injection observability. */
  logger?: Pick<Logger, 'debug' | 'warn' | 'info'>;
  /** Provider-tuned cache behavior. Currently used for DeepSeek automatic prefix cache. */
  cacheProfile?: 'default' | 'deepseek';
  /**
   * Tokens of the per-turn fixed prefix — system prompt plus every tool schema.
   * pi-mono hands the transform only `messages`, so the compression budget
   * cannot see this itself, and an auto-compress trigger measured on messages
   * alone reads a 128k window as roomy while 10k+ tokens are already spent.
   */
  staticContextTokens?: number;
  /**
   * Called with the compacted transcript after context compression succeeds.
   * Lets the owner (agent factory) write the result back to agent state so
   * future turns start from the summary instead of the full history.
   */
  onCompressed?: (messages: any[]) => void;
  /**
   * Kernel M2/M3 judged decisions (`context.forget` / `context.compact`):
   * live-engine getter — the context events are judged only when this
   * resolves to a JudgeEngine and the respective point mode is not 'off'.
   */
  judgeGet?: () => import('../judge/engine.js').JudgeEngine | undefined;
  /**
   * Persist a successful compression summary so the session can resume from it
   * when it next goes cold (restart, runtime eviction, MCP tool-set change).
   *
   * The summary used to live only in a module-level map, so a cold session
   * rebuilt context from raw rows and silently lost everything its own
   * compaction had already distilled. `coveredThroughMs` is the instant the
   * summary was produced: rows created after it are the uncovered tail.
   */
  persistContextSummary?: (info: { summary: string; coveredThroughMs: number }) => void;
  /**
   * Cold-recovery seed (review #P4): the stored compression summary a rebuilt
   * session resumes from, stored under this transform's own scope key at
   * creation so the next compression continues incrementally (UPDATE_PROMPT)
   * instead of re-summarizing from scratch.
   */
  compressionSummarySeed?: string;
}

/**
 * Deictic and temporal back-references — "上次", "当时", "we discussed".
 *
 * This is the K1-4 trigger for the episodic block, and it is deliberately a
 * separate list from `MEMORY_RELEVANT_PATTERNS`: that one decides whether to
 * talk about memory at all (and drives the DeepSeek cache bypass), while this
 * one decides whether the turn is *asking about a past exchange*. A query may
 * match either; the block is injected if it matches one.
 */
const RECALL_QUERY_PATTERNS = [
  /上次|上回|那次|当时|刚才|刚刚|前几天|前阵子|之前|以前/,
  /我们(?:说过|聊过|提过|讨论过)|说过|聊过|讨论过/,
  /\b(last time|earlier|previously|the other day|we (?:discussed|talked|said)|before that)\b/i,
];

function isEpisodicRelevantRequest(text: string): boolean {
  return (
    isMemoryRelevantRequest(text) || RECALL_QUERY_PATTERNS.some((pattern) => pattern.test(text))
  );
}

/**
 * Does this turn refer back to something said or written earlier?
 *
 * The notes lane's trigger, and narrower than {@link isEpisodicRelevantRequest} by
 * design: “记一下这条” is about writing, while the notes block answers “did I write
 * this down”. Only the deictic and temporal patterns say that.
 */
function isBackReferenceQuery(text: string): boolean {
  return RECALL_QUERY_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The words a back-reference must be stripped of before it can be searched.
 *
 * `RECALL_QUERY_PATTERNS` above is a *trigger* list, not a query: every pattern in
 * it is a phrase about the conversation (「上次」, "we discussed"), so searching with
 * it can only match a note that happens to contain 「上次」 — never the note the
 * turn is asking about. The deictic filler goes with them for the same reason:
 * 「那个」 means nothing except next to a back-reference, and it is the word that
 * makes two unrelated notes look alike.
 *
 * Exported because the notes lane's provider lives in agent-factory and must strip
 * exactly the phrases this module triggers on: two lists would let one strip a
 * phrase the other never fires on, and the block would fall back to "recent" for a
 * query that had searchable words all along.
 */
const BACK_REFERENCE_STRIP_PATTERNS: RegExp[] = [
  /上次|上回|那次|当时|刚才|刚刚|前几天|前阵子|之前|以前/g,
  /我们(?:说过|聊过|提过|讨论过)|说过|聊过|讨论过/g,
  /\b(?:last time|earlier|previously|the other day|we (?:discussed|talked|said)|before that)\b/gi,
  /那个|这个|那些|这些|那件事|这件事|件事|东西|呢|吗|吧|啊|嘛/g,
];

/**
 * The query a back-reference should actually search with.
 *
 * Empty (or unsearchable) output is a real answer here, not a failure: “还记得吗”
 * has nothing to look up, and the caller falls back to the newest approved notes
 * rather than searching for the sentence it was handed.
 */
export function stripBackReferencePhrases(text: string): string {
  let rest = text;
  for (const pattern of BACK_REFERENCE_STRIP_PATTERNS) rest = rest.replace(pattern, ' ');
  return rest.replace(/\s+/g, ' ').trim();
}

/** `YYYY-MM-DD` in local time; empty when the timestamp is unreadable. */
function formatInjectionDate(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** One-line excerpt: retrieved chat text is Markdown/HTML-heavy and multi-line. */
function flattenInjectedText(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Render one `<recent_conversation>` entry, shaped like plan §6 K1-4:
 *
 * ```
 * 2026-10-08 · 飞书 · 目录检查
 *   user: 上次那个 Excel 的批量替换脚本放在哪？
 * ```
 */
function formatEpisodicEntry(item: EpisodicContextItem): string {
  const title = item.sessionTitle?.trim();
  const header = [
    formatInjectionDate(item.createdAt),
    item.channel?.trim() ?? '',
    title ? truncate(title, INJECTION_HEADER_MAX_CHARS) : '',
  ]
    .filter((part) => part !== '')
    .join(' · ');
  const excerpt = truncate(
    neutralizePromptTags(flattenInjectedText(item.excerpt)),
    EPISODIC_EXCERPT_MAX_CHARS,
  );
  const speaker = item.role?.trim() || 'unknown';
  const line = `  ${speaker}: ${excerpt}`;
  return header ? `${header}\n${line}` : line;
}

/**
 * Render one `<notes_context>` entry: the note as a reviewer approved it, one line.
 *
 * Title and summary, truncated on the lane's own char caps — not on the token
 * estimate — because a note's summary is prose and a mid-sentence cut is what
 * makes a model answer from half a claim. Neutralised like every other injected
 * string: notes are written by a model (capture) and approved by a human, which
 * is a review of the content, not a guarantee about tags.
 */
function formatNotesEntry(item: NotesContextItem): string {
  const title = truncate(
    neutralizePromptTags(flattenInjectedText(item.title)),
    NOTES_TITLE_MAX_CHARS,
  );
  const summary = truncate(
    neutralizePromptTags(flattenInjectedText(item.summary ?? '')),
    NOTES_SUMMARY_MAX_CHARS,
  );
  return summary ? `- ${title} — ${summary}` : `- ${title}`;
}

/**
 * Render a tagged block from entries, or `null` for an empty lane.
 *
 * `preamble` is the lane's one framing line, when it has one that is not an entry:
 * the notes block's says whether its entries are matches or merely the newest
 * notes, and that sentence may not live inside an entry — the budget can drop the
 * first entry while keeping the second, and a list of matches with no header
 * reads as a list of answers.
 *
 * Budgets are not enforced here: `allocateInjectionCandidates` owns that, because
 * every block shares one pool and a block is only cheap to rebuild while deciding
 * what fits. An empty tag is never rendered — it is pure cost.
 */
function renderInjectedBlock(
  lane: InjectedBlockLane,
  entries: string[],
  preamble?: string,
): string | null {
  if (entries.length === 0) return null;
  const body = entries.join('\n');
  switch (lane) {
    case 'memories':
      return `\n\n<memory_context>\nRelevant remembered information:\n${body}\n</memory_context>`;
    case 'notes':
      return `\n\n<notes_context>\n${preamble ? `${preamble}\n` : ''}${body}\n</notes_context>`;
    default:
      return `\n\n<recent_conversation>\n${body}\n</recent_conversation>`;
  }
}

/**
 * The lanes that own a labelled block, in the order the blocks are appended.
 *
 * Declaration order is also the tie-break for equal weights: memories came
 * first before K5-4 and still do, so an unscored tie never silently demotes the
 * lane the model has always seen first.
 */
type InjectedBlockLane = 'memories' | 'messages' | 'notes';
const INJECTION_LANES: readonly InjectedBlockLane[] = ['memories', 'messages', 'notes'];

/** The debug line each lane logs when its block is appended. */
const LANE_INJECTION_LOG: Record<InjectedBlockLane, string> = {
  memories: 'Memories injected into context',
  messages: 'Episodic conversation injected into context',
  notes: 'Reviewed notes injected into context',
};

/** One entry competing for the shared injection budget (plan §6 K5 item 4). */
interface InjectionCandidate {
  lane: InjectedBlockLane;
  /** Position in the provider's output — the fallback order when no score. */
  rank: number;
  /** Provider-reported relevance in (0, 1], when it reported one. */
  score?: number;
  /** Rendered entry, as it appears inside the block. */
  text: string;
  /** Ids this entry contributes to its lane's telemetry row (ids only). */
  ids: string[];
  /**
   * The item's own text (excerpt), from which the reference check extracts its
   * evidence fragments. Never rendered: the block text above carries headers
   * that must not become evidence.
   */
  referenceText?: string;
  /**
   * Retrieval pool of a memory candidate (`current` / `shared` / `other`,
   * `RetrievedMemory.sourcePool`). Only `memory.inject` reads it: the `current`
   * pool is that lane's live session memory and is never judged away.
   */
  pool?: string;
}

/**
 * Allocation weight for one candidate: bounded, and comparable across lanes.
 *
 * A provider that reports `score` is taken at its word — the value is relevance
 * in (0, 1], which the search-backed providers normalise raw BM25 into, so those
 * lanes land on one curve instead of two magnitudes. A provider that reports
 * nothing is ordered by position, the only information it gave: `1/(rank+1)`
 * puts its best hit at parity with the other lane's best and its second entry at
 * half, which is the honest reading of "the caller did not say how much better".
 * A reported `0` is a real value (an expanded neighbour is context, not a hit),
 * never "unscored".
 */
function candidateWeight(candidate: InjectionCandidate): number {
  const score = candidate.score;
  if (typeof score === 'number' && Number.isFinite(score) && score >= 0) {
    return Math.min(score, 1);
  }
  return 1 / (candidate.rank + 1);
}

function compareInjectionCandidates(a: InjectionCandidate, b: InjectionCandidate): number {
  const byWeight = candidateWeight(b) - candidateWeight(a);
  if (byWeight !== 0) return byWeight;
  // Ties keep the pre-K5-4 order: memories, then the episodic block.
  if (a.lane !== b.lane) return INJECTION_LANES.indexOf(a.lane) - INJECTION_LANES.indexOf(b.lane);
  return a.rank - b.rank;
}

/**
 * One ranking pass over every block: decide what fits the shared budget.
 *
 * Candidates are admitted best-weight first, and each admission is checked
 * against the lane's optional ceiling and the pool as a whole by re-rendering
 * every block — an entry that does not fit is dropped whole, never truncated
 * mid-line, and a lane that fits nothing renders no block at all. A rejected
 * candidate does not stop the pass: a cheaper entry further down can still fit,
 * and keeping the weaker of two excerpts while dropping the stronger is exactly
 * the outcome the pre-K5-4 tail-drop produced anyway.
 *
 * Work is bounded by the item caps (5 + 2 by default), so the re-render per
 * candidate is at most a handful of short strings — no allocation loop can grow
 * with query size.
 */
function allocateInjectionCandidates(
  candidates: InjectionCandidate[],
  budget: ResolvedInjectionBudget,
  preambles?: Partial<Record<InjectedBlockLane, string>>,
): {
  kept: Record<InjectedBlockLane, InjectionCandidate[]>;
  blocks: Record<InjectedBlockLane, string | null>;
} {
  const kept: Record<InjectedBlockLane, InjectionCandidate[]> = {
    memories: [],
    messages: [],
    notes: [],
  };
  const blocks: Record<InjectedBlockLane, string | null> = {
    memories: null,
    messages: null,
    notes: null,
  };
  const laneCeiling: Record<InjectedBlockLane, number> = {
    memories: budget.memoryTokens ?? budget.totalTokens,
    messages: budget.episodicTokens ?? budget.totalTokens,
    notes: budget.notesTokens ?? budget.totalTokens,
  };

  /** Rebuild every block from what is currently kept, and measure the total. */
  const renderKept = (extra?: { lane: InjectedBlockLane; candidate: InjectionCandidate }) => {
    const rendered: Record<InjectedBlockLane, string | null> = {
      memories: null,
      messages: null,
      notes: null,
    };
    let total = 0;
    for (const lane of INJECTION_LANES) {
      const entries = kept[lane];
      const withExtra = extra?.lane === lane ? [...entries, extra.candidate] : entries;
      const block = renderInjectedBlock(
        lane,
        [...withExtra].sort((a, b) => a.rank - b.rank).map((entry) => entry.text),
        preambles?.[lane],
      );
      rendered[lane] = block;
      if (block) total += estimateTokensForText(block);
    }
    return { rendered, total };
  };

  for (const candidate of [...candidates].sort(compareInjectionCandidates)) {
    const lane = candidate.lane;
    // Rebuilt from scratch per candidate (≤9 candidates × 3 short blocks): the
    // rendered block is what the token estimate is measured on, so deciding on
    // anything else would be measuring a different object than the one injected.
    const { rendered, total } = renderKept({ lane, candidate });
    const laneTokens = rendered[lane] ? estimateTokensForText(rendered[lane]) : 0;
    if (laneTokens > laneCeiling[lane]) continue;
    if (total > budget.totalTokens) continue;

    kept[lane].push(candidate);
    for (const changed of INJECTION_LANES) blocks[changed] = rendered[changed];
  }

  return { kept, blocks };
}

// ── Per-turn injection telemetry (plan §6 K0 item 3) ────────────────────────
// The transform is the only place that knows what automatic injection cost a
// turn, and it is the only place that can record it: the ids are chosen here
// and discarded here. One `memory.injection` row is written per prompt build
// (a tool-using turn builds several prompts, each a distinct injection), and
// only when a block was actually appended — a turn with nothing to inject
// stays silent, because one row per empty turn is noise on a phone.

/** The lanes whose blocks are counted; persona/date/canvas are not. */
interface TurnInjection {
  /** What this build offered, per lane, as the reference check sees it. */
  offer: Record<InjectedBlockLane, InjectionOfferItem[]>;
  /** Items rendered into the block; `offer` is shorter when an item carries no id. */
  itemCounts: Record<InjectedBlockLane, number>;
  /** Estimated tokens per lane, measured on the block as built. */
  tokens: Record<InjectedBlockLane, number>;
  /** Provider + block-build time per lane, in milliseconds. */
  latencyMs: Record<InjectedBlockLane, number>;
  /** Blocks actually appended; 0 means the turn injected nothing. */
  blocks: number;
  /** A lane's provider threw and its block was skipped. */
  degraded: boolean;
}

function newTurnInjection(): TurnInjection {
  return {
    offer: { memories: [], messages: [], notes: [] },
    itemCounts: { memories: 0, messages: 0, notes: 0 },
    tokens: { memories: 0, messages: 0, notes: 0 },
    latencyMs: { memories: 0, messages: 0, notes: 0 },
    blocks: 0,
    degraded: false,
  };
}

function recordInjectedLane(
  injection: TurnInjection,
  lane: InjectedBlockLane,
  injected: {
    offer: InjectionOfferItem[];
    itemCount: number;
    block: string;
    latencyMs: number;
  },
): void {
  injection.offer[lane] = injected.offer;
  injection.itemCounts[lane] = injected.itemCount;
  injection.tokens[lane] = Math.ceil(estimateTokensForText(injected.block));
  injection.latencyMs[lane] = Math.round(injected.latencyMs);
  injection.blocks += 1;
}

/**
 * Write the turn's injection facts as one `memory.injection` observation row.
 *
 * `status: 'degraded'` means a lane's provider threw and its block was skipped
 * — the turn completed, but an incomplete injection is invisible to the offline
 * eval and is the one thing only this row can report.
 *
 * Also republishes the offer for `recordInjectionReference` — every lane — and
 * clears it when nothing was injected: a later reader must
 * never be credited to an older prompt build's offer. The scope key the build
 * used is published per session so the turn-end reader, which does not know the
 * effective agent id, can resolve back to this entry.
 */
function reportTurnInjection(
  state: TurnContextState,
  injection: TurnInjection,
  scopeKey: string,
  sessionKey: string | undefined,
): void {
  const offer: InjectedOffer = {
    memories: injection.offer.memories,
    messages: injection.offer.messages,
    notes: injection.offer.notes,
  };
  if (offer.memories.length + offer.messages.length + offer.notes.length > 0) {
    state.injectedOfferBySession.set(scopeKey, offer);
    state.publishedInjectionScope.set(sessionKey || 'default', scopeKey);
  } else {
    state.injectedOfferBySession.delete(scopeKey);
  }
  if (injection.blocks === 0) return;
  const totalTokens =
    injection.tokens.memories + injection.tokens.messages + injection.tokens.notes;
  memoryObservability.record('memory.injection', {
    memoryIds: offer.memories.map((item) => item.id),
    messageIds: offer.messages.map((item) => item.id),
    noteIds: offer.notes.map((item) => item.id),
    itemCounts: {
      memories: injection.itemCounts.memories,
      messages: injection.itemCounts.messages,
      notes: injection.itemCounts.notes,
    },
    estimatedTokens: {
      memories: injection.tokens.memories,
      messages: injection.tokens.messages,
      notes: injection.tokens.notes,
      total: totalTokens,
    },
    latencyMs: {
      memories: injection.latencyMs.memories,
      messages: injection.latencyMs.messages,
      notes: injection.latencyMs.notes,
    },
    status: injection.degraded ? 'degraded' : 'ok',
  });
}

/**
 * Record that a consumer acted on something this session's last prompt build
 * injected (plan §6 K0 item 3, ②「是否被引用」), for any lane.
 *
 * A turn-end reader (`readInjectionReferences`) has no tool to quote, so it
 * proves use from the answer text and calls this emitter with the ids whose
 * fragments it found.
 *
 * Calling this with an id that was not offered — or offering the same id twice
 * in one build — records nothing.
 *
 * `refs` are the candidate references from the consumer, unparsed: matching
 * belongs here, next to the offer list.
 */
export function recordInjectionReference(params: {
  agentId?: string;
  sessionKey?: string;
  toolName: string;
  refs: string[];
  /** Which lane's offer these refs may match. */
  lane?: InjectedBlockLane;
}): void {
  const state = sharedTurnContextState;
  const lane = params.lane ?? 'messages';
  const scopeKey = injectionScopeKey(params.agentId, params.sessionKey);
  const offer = state.injectedOfferBySession.get(scopeKey);
  if (!offer) return;
  const offered = offer[lane];
  if (offered.length === 0) return;

  const referenced = new Set<string>();
  for (const ref of params.refs) {
    const trimmed = ref.trim();
    if (trimmed === '') continue;
    for (const item of offered) {
      if (item.id === trimmed) referenced.add(item.id);
    }
  }
  if (referenced.size === 0) return;

  recordReferencedIds(state, scopeKey, offer, lane, params.toolName, Array.from(referenced));
}

/**
 * Consume the referenced ids from an offer and emit the correlation row.
 *
 * Shared by both producers so "matched, consumed, recorded" cannot drift apart:
 * the tool path passes ids it matched, the turn-end path passes ids whose
 * fragments it found in the answer.
 */
function recordReferencedIds(
  state: TurnContextState,
  scopeKey: string,
  offer: InjectedOffer,
  lane: InjectedBlockLane,
  toolName: string,
  ids: string[],
): void {
  const referenced = new Set(ids);
  const offered = offer[lane];

  // Consume: one reference per offer, so reading the same item twice in a turn
  // is one reference, and an id offered again next build can be credited again.
  state.injectedOfferBySession.set(scopeKey, {
    ...offer,
    [lane]: offered.filter((item) => !referenced.has(item.id)),
  });
  emitInjectionReference(lane, toolName, Array.from(referenced));
}

/**
 * The one place a `memory.injection.referenced` row is written.
 *
 * The `lane` field is what separates a memory id from a message id from a note id
 * in the row.
 */
function emitInjectionReference(lane: InjectedBlockLane, toolName: string, ids: string[]): void {
  memoryObservability.record('memory.injection.referenced', {
    lane,
    toolName,
    memoryIds: lane === 'memories' ? ids : [],
    messageIds: lane === 'messages' ? ids : [],
    noteIds: lane === 'notes' ? ids : [],
  });
}

/**
 * The offer a turn-end reader should look at: the one this session's last build
 * published.
 *
 * The registry key is `agentId:sessionKey` so two agents sharing a session never
 * read each other's injections, but the caller with an answer in hand
 * (agent-service) does not know the agent id the transform was built with — the
 * factory derives it from the resolved agent config, and `options.agentId` is
 * unset on the ordinary IM path, where the key reads `default:<session>`.
 * Guessing `*:<session>` there would silently never match, so the published key
 * is the resolution and the caller's own key is only the fallback.
 */
function resolveOfferScope(
  state: TurnContextState,
  agentId: string | undefined,
  sessionKey: string | undefined,
): string {
  return (
    state.publishedInjectionScope.get(sessionKey || 'default') ??
    injectionScopeKey(agentId, sessionKey)
  );
}

/**
 * Turn-end reader: was an injected memory, excerpt or note actually used (plan
 * §6 K0 item 3, ②「是否被引用」)?
 *
 * The transform returns before the answer exists, so the lanes that the answer
 * may have read can only be checked after generation. The evidence is literal: an item counts when a fragment of
 * the text that was injected appears in the answer, matched through the same
 * normalisation `referenceFragments` applied at build time. Nothing else — not
 * a topic word, not a paraphrase — is evidence, and the rule is intentionally
 * one-sided: a false "it was used" makes the metric a lie, a miss only costs a
 * datapoint.
 *
 * Matching consumes the offer exactly as the tool path does, so one answer
 * cannot credit the same memory twice, and the registry's TTL bounds how long
 * anything here can still be attributed to a build.
 *
 * Cost is bounded by construction: ≤8 offers per lane, ≤2 fragments of ≤60
 * characters each, one scan of ≤20 KB of answer, once per assistant turn, and
 * no allocation proportional to session history. Callers may therefore run it
 * inline — but it is still a metric, so agent-service calls it inside a guard:
 * a failed metric must not fail a turn.
 */
export function readInjectionReferences(params: {
  agentId?: string;
  sessionKey?: string;
  answerText: string;
}): void {
  const state = sharedTurnContextState;
  const answer = params.answerText;
  if (!answer) return;
  const haystack = normalizeReferenceText(answer.slice(0, REFERENCE_MAX_ANSWER_CHARS));
  if (haystack === '') return;
  const scopeKey = resolveOfferScope(state, params.agentId, params.sessionKey);

  const offer = state.injectedOfferBySession.get(scopeKey);
  if (offer) {
    // A lane is deliberately absent here when its reference is an id the model
    // asked for by name, which is proof, not a likeness
    // test.
    for (const lane of INJECTION_LANES) {
      const matched = offer[lane]
        .slice(0, REFERENCE_MAX_ITEMS_PER_LANE)
        .filter((item) => isReferenced(item, haystack))
        .map((item) => item.id);
      if (matched.length === 0) continue;
      recordReferencedIds(state, scopeKey, offer, lane, ANSWER_REFERENCE_CONSUMER, matched);
    }
  }
}

/**
 * Is this offer item present in the answer?
 *
 * Any one of its fragments (a quoted clause) is enough. Empty fragments are
 * never evidence, so an item that normalised to nothing cannot match on the
 * strength of it.
 */
function isReferenced(item: InjectionOfferItem, haystack: string): boolean {
  return item.fragments.some((fragment) => fragment !== '' && haystack.includes(fragment));
}

/**
 * Convert a string user message content to an array of content blocks,
 * preserving the original text as the first block.
 *
 * Array input is copied, not returned as-is: callers append injected blocks to
 * what they get back, and that array is usually the live `AgentMessage.content`
 * held by `agent.state.messages` — mutating it there would leak injected
 * context (date hints, memories) into the persisted transcript.
 */
function ensureContentBlocks(content: string | any[]): any[] {
  if (Array.isArray(content)) return [...content];
  return [{ type: 'text', text: content }];
}

/**
 * Structural guardrail on entries per request: the transcript bound every path
 * shares with the cold-session reload.
 *
 * This used to BE the bound: 100 entries trimmed the transcript by message
 * count, written when a turn was two entries. Tool use ended that equivalence
 * (one turn = the user message + one assistant message per model response + one
 * toolResult per call), so the count now only stops pathological transcripts —
 * the real bound is the token budget in `context-budget.ts`.
 */
export const MAX_CONTEXT_MESSAGES = CONTEXT_MESSAGE_GUARDRAIL;

/**
 * Create a context transform function.
 */
export function createTransformContext(options?: TransformOptions) {
  const state = options?.turnState ?? sharedTurnContextState;
  const maxMessages = options?.maxMessages ?? MAX_CONTEXT_MESSAGES;
  const memoryRetriever = options?.memoryRetriever;
  const autoRecall = options?.autoRecall ?? false;
  const autoRecallFrequency = options?.autoRecallFrequency ?? 'first';
  const sessionKey = options?.sessionKey;
  const agentId = options?.agentId;
  // Session-scoped cache key namespaced by agentId: two agents sharing a
  // sessionKey (mid-chat agent switch) never read each other's injected
  // state — persona text, recall flags, canvas signatures, compression
  // progress.
  const nsSessionKey = injectionScopeKey(agentId, sessionKey);
  // Review 2026-12-07 #P4: seed the incremental-compression state from the
  // cold-recovery path. The seed rides through `factory.create()` options so
  // it is stored under THIS transform's own `nsSessionKey` — a module-level
  // setter called from agent-service cannot know the runtimeAgentId the
  // factory resolves (`policyAgentId ?? agentConfig.id ?? options.agentId`),
  // and a `*:session` key would never be read. Symmetric with the
  // `persistContextSummary` write side, which is also driven by this closure.
  if (options?.compressionSummarySeed?.trim()) {
    state.lastCompressionSummaryBySession.set(nsSessionKey, options.compressionSummarySeed);
  }
  const snapshotMode =
    options?.snapshotMode ?? (autoRecallFrequency === 'every' ? 'every' : 'first');

  // Capture language for per-message date injection (per-instance config,
  // NOT session state — see module-level caches above for the hoisted ones)
  const injectDate = options?.injectDate === true;
  const cacheProfile = options?.cacheProfile ?? 'default';
  const prefixTokens = options?.staticContextTokens ?? 0;
  const injectionBudget = resolveInjectionBudget(options?.injectionBudget);
  const dateGranularity = 'day';

  /**
   * Index (into the non-system part of the transcript) of the first message the
   * window keeps, or -1 before the first trim.
   *
   * A stateless `slice(-maxMessages)` slides forward on every call, and the
   * first message is the cache anchor (`[system] + first message`), so a long
   * tool turn re-billed its 32k-token prompt on EVERY cycle: measured as seven
   * consecutive `cache prefix changed` events with `firstDiffIndex: 1` and
   * `sharedChars` equal to the system prompt alone. Pinning the boundary here
   * makes the window a block of `maxMessages` that only advances when it is
   * full, which costs one re-billed call per advance instead of all of them.
   */
  let pinnedTrimStart = -1;

  /**
   * Conversation budget for this runtime: `window - outputReserve - staticPrompt`,
   * clamped in `context-budget.ts`. Resolved once per runtime because the
   * transcript trim and the compression trigger have to agree — two thresholds
   * meant hard truncation could fire while compression still thought it had
   * hundreds of thousands of tokens of room (measured: 1M declared window,
   * ~55k-token trim).
   */
  const contextBudget = resolveContextBudget({
    contextWindow: options?.compressConfig?.contextWindow ?? options?.modelWindow?.contextWindow,
    // The larger of the model's own output reservation and the compression
    // reserve: both are output the request must leave room for.
    maxOutputTokens: Math.max(
      options?.modelWindow?.maxOutputTokens ?? 0,
      options?.compressConfig?.config.reserveTokens ?? 0,
    ),
    staticContextTokens: prefixTokens,
    // Review #P13: calibrate ONCE, here at the single source both the trim
    // and the compression trigger derive from. The EMA lives in module state
    // (token-calibration.ts), so a rebuilt runtime picks up the factor its
    // predecessor learned; within one runtime it is frozen — a moving budget
    // would re-pin the cache anchor per drift step. Do NOT also multiply the
    // factor into a trigger comparison: that would calibrate twice.
    calibrationFactor: sessionKey ? calibrationFactor(sessionKey) : 1,
  });

  return async (messages: any[], _signal?: AbortSignal): Promise<any[]> => {
    const result = [...messages];
    // Injection telemetry for this prompt build (plan §6 K0 item 3), emitted
    // once at the single exit below.
    const injection = newTurnInjection();
    // Every per-turn block (date, memories, notes, canvas, bridge reminder,
    // persona) is collected here and rendered as ONE trailing message at the
    // exit, never spliced into a message the transcript will replay.
    //
    // Why it matters: provider prefix caches match the leading messages byte for
    // byte (the gateway we use anchors a cache entry on `[system] + the first
    // user message`; a divergence INSIDE that message drops the hit to 0, while
    // a divergence at a message boundary keeps every leading message cached).
    // Splicing into a user message therefore cost the whole conversation its
    // cache from the next turn on — the injected blocks are never persisted, so
    // the replayed message is always the bare text. A trailing message only
    // moves the divergence to the end of the prompt.
    const trailingBlocks: any[] = [];
    const appendTrailing = (text: string | null | undefined): void => {
      if (!text || text.trim().length === 0) return;
      trailingBlocks.push({ type: 'text', text, injected: true });
    };
    // The memory lane's candidates for this build. Retrieval happens here, but
    // admission is the shared allocation pass's job (plan §8 S5): the lane used
    // to append its block unconditionally, outside the per-turn budget.
    const memoryLane: {
      candidates: InjectionCandidate[];
      latencyMs: number;
      /**
       * The full (pre-budget) block text, kept only as the DeepSeek cache
       * signature: it must be compared against the same thing next build, which
       * a post-allocation block is not.
       */
      signature: string | null;
    } = { candidates: [], latencyMs: 0, signature: null };

    // A/B: render the ACTIVE skill's prompt layers FIRST in the trailing
    // block — it is the turn's task instruction, ahead of the date and the
    // injected context lanes. Content comes pre-joined from the factory
    // (assembly's '\n\n' join); neutralized like every other untrusted block.
    if (options?.skillLayersProvider) {
      try {
        const skillLayers = options.skillLayersProvider();
        if (skillLayers?.trim()) {
          appendTrailing(
            `<active_skill>\n${neutralizePromptTags(skillLayers.trim())}\n</active_skill>\n`,
          );
          options?.logger?.debug(
            { sessionKey, chars: skillLayers.length },
            'Skill layers rendered into trailing block (placement: trailing)',
          );
        }
      } catch {
        options?.logger?.debug(
          { sessionKey },
          'Skill layer rendering failed — continuing without it',
        );
      }
    }

    // Inject date/time into the turn's trailing block so the LLM knows today's
    // date. Precise time is only appended for clearly time-sensitive turns.
    if (injectDate) {
      const datePrefix = formatCurrentDatePrefix(dateGranularity);
      const lastUserMsg = [...result].reverse().find((m: any) => m.role === 'user');
      if (lastUserMsg?.content) {
        appendTrailing('\n\n' + datePrefix);
        if (isTimeSensitiveRequest(getMessageText(lastUserMsg.content))) {
          appendTrailing('\n\n' + formatCurrentDatePrefix('minute'));
        }
      }
    }

    // Voice turns get a strict spoken-reply style only for the current turn.
    // It rides in the trailing block so the cached system prompt and every
    // transcript message stay byte-identical, and a typed turn right after
    // never inherits it.
    if (options?.voiceReplyProvider) {
      try {
        const voiceReply = options.voiceReplyProvider();
        if (voiceReply?.trim()) {
          appendTrailing(`\n\n<voice_reply>\n${voiceReply.trim()}\n</voice_reply>`);
          options?.logger?.debug({ sessionKey }, 'Voice reply style injected into context');
        }
      } catch {
        options?.logger?.debug(
          { sessionKey },
          'Voice reply style injection failed — continuing without it',
        );
      }
    }

    // Determine which recall strategy to use
    const useSnapshot = memoryRetriever && agentId && snapshotMode !== 'off';

    if (useSnapshot) {
      // V2: Agent-aware snapshot memory injection via retrieveGrouped
      const lastUserMsg = [...result].reverse().find((m: any) => m.role === 'user');
      if (lastUserMsg?.content) {
        const blocks = ensureContentBlocks(lastUserMsg.content);
        const query = getUserQueryText(blocks);
        // Skip very short messages — too vague for meaningful memory search
        if (query.trim().length >= 5) {
          const laneStarted = performance.now();
          try {
            const cacheKey = nsSessionKey;
            let memories: RetrievedMemory[];
            if (snapshotMode === 'first' && state.snapshotMemoryCache.has(cacheKey)) {
              memories = state.snapshotMemoryCache.get(cacheKey)!;
            } else {
              memories = await memoryRetriever.retrieveGrouped({
                query,
                agentId,
                topK: 5,
                // The session being recalled for (plan §8 S8): without it a
                // `scope: 'session'` summary from any past session of this
                // agent is a full-weight `current`-pool candidate.
                scopeKey: sessionKey,
                // A bot chat recalls inside the bot's scope; the session key
                // above keeps its session-reweighting meaning either way.
                ...(options?.memoryScope ? { accessScope: options.memoryScope } : {}),
              });
              if (snapshotMode === 'first') {
                state.snapshotMemoryCache.set(cacheKey, memories);
              }
            }

            if (memories.length > 0) {
              const lane = memoryLaneCandidates(memories, query);
              const memoryKey = nsSessionKey;
              const previous = lane
                ? state.deepseekMemorySignatureBySession.get(memoryKey)
                : undefined;
              const shouldInjectMemory =
                lane !== null &&
                (cacheProfile !== 'deepseek' ||
                  previous !== lane.signature ||
                  isMemoryRelevantRequest(query));
              if (lane && shouldInjectMemory) {
                memoryLane.candidates = lane.candidates;
                memoryLane.signature = lane.signature;
                memoryLane.latencyMs = performance.now() - laneStarted;
              } else if (lane) {
                options?.logger?.debug(
                  { sessionKey: memoryKey, count: lane.candidates.length },
                  'Repeated memory context skipped for DeepSeek cache profile',
                );
              }
            }
          } catch {
            injection.degraded = true;
            options?.logger?.debug('Memory retrieval failed — continuing without memory context');
          }
        }
      }
    } else {
      // Classic auto-recall logic (existing behavior for backward compatibility)
      const shouldRecall =
        autoRecall &&
        memoryRetriever &&
        (autoRecallFrequency === 'every' || !state.autoRecalledSessions.has(nsSessionKey));

      if (shouldRecall) {
        const lastUserMsg = [...result].reverse().find((m: any) => m.role === 'user');
        if (lastUserMsg?.content) {
          const blocks = ensureContentBlocks(lastUserMsg.content);
          const query = getUserQueryText(blocks);
          // Skip very short messages — too vague for meaningful memory search
          if (query.trim().length >= 5) {
            const laneStarted = performance.now();
            try {
              const memories = await memoryRetriever.retrieve({
                query,
                topK: cacheProfile === 'deepseek' ? 8 : 5,
                // Bot chats recall inside the bot's own scope instead of the
                // shared user pool (§5.1); no bot keeps `user`, unchanged.
                scope: options?.memoryScope?.scope ?? 'user',
                ...(options?.memoryScope?.scopeKey !== undefined
                  ? { scopeKey: options.memoryScope.scopeKey }
                  : {}),
              });

              if (memories.length > 0) {
                const lane = memoryLaneCandidates(memories, query);
                const memoryKey = nsSessionKey;
                const previous = lane
                  ? state.deepseekMemorySignatureBySession.get(memoryKey)
                  : undefined;
                const shouldInjectMemory =
                  lane !== null &&
                  (cacheProfile !== 'deepseek' ||
                    previous !== lane.signature ||
                    isMemoryRelevantRequest(query));
                if (lane && shouldInjectMemory) {
                  memoryLane.candidates = lane.candidates;
                  memoryLane.signature = lane.signature;
                  memoryLane.latencyMs = performance.now() - laneStarted;
                } else if (lane) {
                  options?.logger?.debug(
                    { sessionKey: memoryKey, count: lane.candidates.length },
                    'Repeated memory context skipped for DeepSeek cache profile',
                  );
                }
              }
            } catch (err) {
              injection.degraded = true;
              options?.logger?.debug(
                { err },
                'Memory retrieval failed — continuing without memory context',
              );
            }
            state.autoRecalledSessions.set(nsSessionKey, true);
          }
        }
      }
    }

    // ── K1-4 + K5-4: the labelled blocks, one shared budget ──
    // Every lane is consulted first, then ONE ranking pass decides what fits the
    // plan's ≤400-token budget (K5-4, plus the memory lane since plan §8 S5):
    // the blocks keep their labels and their order in the message — the labels
    // are what the model reads — but a weak excerpt can no longer spend budget a
    // stronger one needed.
    // Each lane keeps its own failure mode (log + skip, the turn always
    // completes) and its own telemetry fields.
    //
    // The episodic lane is still gated on a recall-shaped turn: "上次那个方案叫什么"
    // needs the original wording, while "写一个排序函数" must not pay for it.
    // The notes lane shares that gate — a back-reference is the one question that
    // can be answered from a note — but not the memory-relevant half of it: "记一下
    // 这条" is about writing, and a block of existing notes would be an answer to a
    // question nobody asked.
    {
      const lastUserMsg = [...result].reverse().find((m: any) => m.role === 'user');
      const query = lastUserMsg?.content ? getUserQueryText(lastUserMsg.content) : '';
      // `memory.inject` (action #2): the judge may EXCLUDE a candidate it is
      // confident this turn cannot use. Every uncertain answer — off, no
      // engine, shadow, gray, timeout, outage — keeps the lane exactly as the
      // retriever ranked it, so the fallback is today's block byte for byte.
      // Runs before allocation on purpose: the pool and char caps below then
      // measure the block that actually reaches the prompt.
      const memoryLaneKept =
        memoryLane.candidates.length === 0
          ? { kept: memoryLane.candidates, judgedMs: 0 }
          : await excludeUnrelatedMemories({
              state,
              request: query,
              candidates: memoryLane.candidates,
              scopeKey: nsSessionKey,
              judgeGet: options?.judgeGet,
              sessionId: sessionKey,
              logger: options?.logger,
            });
      const candidates: InjectionCandidate[] = [...memoryLaneKept.kept];
      const laneLatencyMs: Record<InjectedBlockLane, number> = {
        // Retrieval + judgement: both are what this lane cost this build.
        memories: memoryLane.latencyMs + memoryLaneKept.judgedMs,
        messages: 0,
        notes: 0,
      };
      const preambles: Partial<Record<InjectedBlockLane, string>> = {};

      if (
        options?.episodicContextProvider &&
        query.trim().length >= 5 &&
        isEpisodicRelevantRequest(query)
      ) {
        const laneStarted = performance.now();
        try {
          const items = options.episodicContextProvider(query) ?? [];
          items
            .filter((item) => typeof item?.excerpt === 'string' && item.excerpt.trim() !== '')
            .slice(0, injectionBudget.episodicMaxItems)
            .forEach((item, rank) => {
              candidates.push({
                lane: 'messages',
                rank,
                score: item.score,
                text: formatEpisodicEntry(item),
                ids: item.messageId ? [item.messageId] : [],
                // The excerpt, not the rendered line: the date/channel/speaker
                // header is not something the model can quote back.
                referenceText: item.excerpt,
              });
            });
        } catch {
          injection.degraded = true;
          options?.logger?.debug('Episodic context injection failed — continuing without it');
        }
        laneLatencyMs.messages = performance.now() - laneStarted;
      }

      if (options?.notesContextProvider && query.trim() !== '' && isBackReferenceQuery(query)) {
        const laneStarted = performance.now();
        try {
          const offer = options.notesContextProvider(query);
          const items = (offer?.items ?? [])
            .filter((item) => typeof item?.title === 'string' && item.title.trim() !== '')
            .slice(0, injectionBudget.notesMaxItems);
          if (items.length > 0) {
            // The mode line is the lane's, not an entry's: it has to survive the
            // budget dropping the first entry.
            preambles.notes = NOTES_BLOCK_HEADER[offer?.mode ?? 'matched'];
            items.forEach((item, rank) => {
              candidates.push({
                lane: 'notes',
                rank,
                text: formatNotesEntry(item),
                ids: [item.id],
                // Title + summary, never the framing line: the header is not
                // something the model can quote back.
                referenceText: `${item.title} ${item.summary}`,
              });
            });
          }
        } catch {
          injection.degraded = true;
          options?.logger?.debug('Notes context injection failed — continuing without it');
        }
        laneLatencyMs.notes = performance.now() - laneStarted;
      }

      if (lastUserMsg?.content && candidates.length > 0) {
        const allocation = allocateInjectionCandidates(candidates, injectionBudget, preambles);
        const appendedBlocks: any[] = [];
        for (const lane of INJECTION_LANES) {
          const block = allocation.blocks[lane];
          if (!block) continue;
          appendedBlocks.push({ type: 'text', text: block, injected: true });
          // Rendered order (rank), not admission order: the block is what the
          // model reads, and the ids must describe that block.
          const kept = [...allocation.kept[lane]].sort((a, b) => a.rank - b.rank);
          recordInjectedLane(injection, lane, {
            // One offer item per id: the reference check names what was
            // injected, and an entry with no id cannot be named.
            offer: kept.flatMap((entry) =>
              entry.ids.map((id) => ({
                id,
                fragments: referenceFragments(entry.referenceText),
              })),
            ),
            itemCount: kept.length,
            block,
            latencyMs: laneLatencyMs[lane],
          });
          options?.logger?.debug(
            { count: kept.length, tokens: Math.ceil(estimateTokensForText(block)) },
            LANE_INJECTION_LOG[lane],
          );
        }
        // Only once the lane survived the pool: caching the signature of a block
        // the budget then dropped would suppress the retry the DeepSeek profile
        // is supposed to make cheap, not skipped.
        if (
          cacheProfile === 'deepseek' &&
          memoryLane.signature !== null &&
          allocation.kept.memories.length > 0
        ) {
          state.deepseekMemorySignatureBySession.set(nsSessionKey, memoryLane.signature);
        }
        if (appendedBlocks.length > 0) {
          for (const block of appendedBlocks) appendTrailing(block?.text);
        }
      }
    }

    // ── Inject Mermaid canvas summary BEFORE persona ──
    // Mermaid may reference stale names from conversation history; persona
    // comes last to ensure the current preferred name overrides old references.
    if (options?.mermaidCanvasConfig?.enabled && options?.mermaidCanvas) {
      try {
        const nodes = options.mermaidCanvas.getAllNodes();
        const total = nodes.length;
        const completed = nodes.filter((n) => n.status !== 'running').length;
        const currentPhase = options.mermaidCanvas.getCurrentPhase();
        const lastUserMsg = [...result].reverse().find((m: any) => m.role === 'user');
        const currentUserText = lastUserMsg ? getUserQueryText(lastUserMsg.content) : '';
        const canvasKey = nsSessionKey;
        const canvasSignature = `${total}:${completed}:${currentPhase}`;
        const previousCanvasSignature = state.deepseekCanvasSignatureBySession.get(canvasKey);
        const shouldSkipCanvas =
          cacheProfile === 'deepseek' &&
          total > 0 &&
          completed === total &&
          previousCanvasSignature === canvasSignature &&
          !isCanvasRelevantRequest(currentUserText);

        if (shouldSkipCanvas) {
          options.logger?.debug(
            { sessionKey: canvasKey, nodeCount: total, currentPhase },
            'Repeated static Mermaid canvas skipped for DeepSeek cache profile',
          );
        } else if (nodes.length <= options.mermaidCanvasConfig.maxNodesInContext) {
          const canvasText = neutralizePromptTags(
            options.mermaidCanvasConfig.injectFormat === 'full'
              ? options.mermaidCanvas.toMermaid()
              : options.mermaidCanvas.toContextSummary(),
          );
          if (canvasText) {
            const canvasHint = `\n\n<task_progress>\n${canvasText}\n</task_progress>`;
            if (lastUserMsg) {
              appendTrailing(canvasHint);
              options.logger?.debug(
                {
                  sessionKey,
                  nodeCount: nodes.length,
                  injectFormat: options.mermaidCanvasConfig.injectFormat,
                  maxNodesInContext: options.mermaidCanvasConfig.maxNodesInContext,
                },
                'Mermaid canvas injected into context',
              );
              // Cache the signature only after the canvas was actually
              // injected — otherwise a skipped injection would suppress
              // future injections of the same canvas.
              if (cacheProfile === 'deepseek')
                state.deepseekCanvasSignatureBySession.set(canvasKey, canvasSignature);
            }
          }
        } else {
          // Too many nodes — inject a concise count summary instead
          const max = options.mermaidCanvasConfig.maxNodesInContext;
          const countHint = `\n\n<task_progress>\n[task progress] phase: ${neutralizePromptTags(currentPhase)} (${completed}/${total} done, showing the latest ${max}/${total} steps)\n</task_progress>`;
          if (lastUserMsg) {
            appendTrailing(countHint);
            options.logger?.debug(
              {
                sessionKey,
                nodeCount: total,
                completed,
                currentPhase,
                maxNodesInContext: max,
              },
              'Mermaid canvas compact progress injected into context',
            );
            if (cacheProfile === 'deepseek')
              state.deepseekCanvasSignatureBySession.set(canvasKey, canvasSignature);
          }
        }
      } catch (err) {
        options.logger?.warn(
          {
            sessionKey,
            err: err instanceof Error ? err.message : String(err),
          },
          'Mermaid canvas injection failed',
        );
        // Mermaid canvas injection failure should not block the LLM call
      }
    }

    // ── Inject per-turn reinforcement (skill compliance), before the bridge
    // reminder and persona (both follow; persona must come last so the
    // current preferred name overrides stale references). Trailing block, not
    // the system prompt: it is a per-turn fact, and any per-turn byte in the
    // head re-bills the whole prompt.
    if (options?.reinforcementProvider) {
      try {
        const reinforcement = options.reinforcementProvider();
        if (reinforcement?.trim()) {
          appendTrailing(`\n\n${reinforcement.trim()}`);
          options?.logger?.debug({ sessionKey }, 'Skill reinforcement injected into context');
        }
      } catch {
        options?.logger?.debug(
          { sessionKey },
          'Reinforcement injection failed — continuing without it',
        );
      }
    }

    // Inject persona AFTER Mermaid so the current preferred name overrides any
    // stale name references from conversation history or Mermaid summary.

    // ── Inject Desktop Bridge reminder ──
    // Re-rendered on EVERY build (review P1): the trailing block is not
    // persisted and the next turn's replay replaces it with the assistant's
    // reply, so the old once-per-session gate left the model without the
    // reminder from turn 2 on. `undefined` (bridge disconnected) still injects
    // nothing.
    if (options?.desktopBridgeReminderProvider) {
      const reminderText = options.desktopBridgeReminderProvider(sessionKey);
      if (reminderText) {
        const lastUserMsg = [...result].reverse().find((m: any) => m.role === 'user');
        if (lastUserMsg?.content) {
          appendTrailing(`${reminderText}\n\n---\n`);
          options?.logger?.debug(
            { bridgeKey: nsSessionKey },
            'Desktop Bridge reminder injected into context',
          );
        }
      }
    }

    if (options?.personaContextProvider) {
      const lastUserMsg = [...result].reverse().find((m: any) => m.role === 'user');
      if (lastUserMsg?.content) {
        try {
          const personaText = options.personaContextProvider();
          if (personaText?.trim()) {
            // Re-rendered on EVERY build (review P1): the trailing block dies
            // with the turn, so a once-per-session gate made persona invisible
            // from turn 2 on. The cached text is only a change-detection log.
            const previousPersonaText = state.personaTextBySession.get(nsSessionKey);
            if (previousPersonaText !== undefined && previousPersonaText !== personaText) {
              options?.logger?.debug(
                { sessionKey, changed: true },
                'Persona text changed since the last build',
              );
            }
            options?.logger?.debug(
              { personaText: personaText.slice(0, 120) },
              'Persona injected into context',
            );
            appendTrailing(`<persona>\n${neutralizePromptTags(personaText)}\n</persona>\n`);
            state.personaTextBySession.set(nsSessionKey, personaText);
          }
        } catch {
          options?.logger?.debug('Persona injection failed — continuing without persona context');
        }
      }
    }

    // Deferred tools the transcript has already unlocked. The agent loop turns a
    // tool result's `addedToolNames` into a system message carrying
    // `toolsAdded`, so the transcript — not the turn's bridge closure, which is
    // rebuilt every request — is what knows a tool is now callable by name.
    //
    // The tool_search declaration used to say this, but it is part of the cached
    // prefix and may not render per-turn state (a changed declaration cost the
    // request its whole cache). Same facts, cache-safe channel: a trailing block.
    const unlockedToolNames = new Set<string>();
    // Skip the leading system message: it declares the session's INITIAL tool
    // set (createInitialSystemMessage), so reading it would list every core tool
    // as if it had been discovered. Only mid-transcript declarations are unlocks.
    for (const message of result.slice(1)) {
      if (message?.role !== 'system') continue;
      for (const tool of message.toolsAdded ?? []) {
        const name = String(tool?.name ?? '').trim();
        if (name) unlockedToolNames.add(name);
      }
      for (const tool of message.toolsRemoved ?? []) {
        const name = String(tool?.name ?? '').trim();
        if (name) unlockedToolNames.delete(name);
      }
    }
    if (unlockedToolNames.size > 0) {
      const names = [...unlockedToolNames];
      // Declarations serialize BEFORE the messages, so a tool that entered the
      // declaration block mid-turn re-bills the whole prompt — a head change the
      // factory's `cache head` line cannot report, because that hash covers what
      // the factory rendered at construction. One line per unlocked tool (not
      // per request: the chain keeps the `toolsAdded` message forever) is what
      // makes an otherwise unexplained 0 % answerable from the log.
      const newlyUnlocked = sessionKey ? noteMidTurnUnlocks(sessionKey, names) : [];
      if (newlyUnlocked.length > 0) {
        options?.logger?.info(
          {
            sessionId: sessionKey,
            unlocked: newlyUnlocked,
            declaredNow: names.length,
            billedAtFullPrice: true,
          },
          'tools unlocked mid-turn — the declarations no longer match the head fingerprint, so this request re-bills the prefix',
        );
      }
      const listed = names.slice(0, MAX_UNLOCKED_TOOLS_IN_CONTEXT).join(', ');
      const more =
        names.length > MAX_UNLOCKED_TOOLS_IN_CONTEXT
          ? ` (+${names.length - MAX_UNLOCKED_TOOLS_IN_CONTEXT} more)`
          : '';
      // English, like the system prompt and the tool declarations themselves —
      // the only Chinese-labelled blocks in this file predate that convention.
      appendTrailing(
        `\n\n<unlocked_tools>\n[already unlocked — these are in your tools list; call them by name, no need to search] ${listed}${more}\n</unlocked_tools>`,
      );
    }

    // Orchestration nudge produced at this run's round boundary
    // (`prepareNextTurnWithContext` → `setPendingReflection`). It lives in the
    // trailing block on purpose: appended to the message chain it would sit in
    // the MIDDLE of the turn and be missing from the next turn's replay, which
    // diverged the prefix at that index and re-billed everything after it
    // (measured 2026-12-08: 92.7 % of a cacheable prefix lost on one turn).
    // As part of the one message every request replaces, the divergence can
    // only ever be at the tail, and the model still reads the nudge on every
    // remaining request of the turn it was produced for.
    //
    // Keyed by the RAW session id, like every writer of this state: the factory
    // queues under `sessionId` and `AgentService` clears at the turn boundaries,
    // so the agent-namespaced injection scope would be a key nobody else holds.
    const pendingReflection = sessionKey ? getPendingReflection(sessionKey) : undefined;
    if (pendingReflection) appendTrailing(`\n\n${pendingReflection}`);

    // ── v9: Auto context compression (pi-style) ──
    // Trigger: (prefix + estimatedTokens) > contextWindow - reserveTokens.
    // Keeps keepRecentTokens worth of recent messages, compresses older ones.
    // Hard truncation below is the safety net.
    const compressCfg = options?.compressConfig;
    // Set when compression replaced the head on this call: the compressor
    // bounds the transcript against the same window, so the window trim below
    // would bound the same conversation twice with two different numbers.
    let compressedThisCall = false;
    if (compressCfg?.config.enabled && sessionKey) {
      // The prefix (system prompt + tool schemas) is part of the request the
      // provider sizes, but is not part of `result` — leaving it out made the
      // trigger fire thousands of tokens late on tool-heavy profiles. The
      // trailing injected block goes into the request too, so it is counted
      // here as well (it is appended after this budget is checked).
      const trailingTokens =
        trailingBlocks.length > 0
          ? estimateTokensForText(trailingBlocks.map((b: any) => String(b.text ?? '')).join(''))
          : 0;
      const estimatedTokens = estimateTokensCached(result) + prefixTokens + trailingTokens;
      const messageWindow = Math.max(1000, compressCfg.contextWindow - prefixTokens);
      // Same budget the trim uses, so compression happens BEFORE the hard trim
      // can drop anything: `contextBudget.tokens` already subtracts the output
      // reservation and the static prefix, which is exactly the room left for
      // messages. The old `window - reserveTokens` threshold never fired on a
      // large declared window (1M - 16k), so a long turn went straight to the
      // trim and re-billed the cache instead of being summarized.
      const triggerThreshold =
        cacheProfile === 'deepseek'
          ? Math.min(contextBudget.tokens + prefixTokens, 12000)
          : contextBudget.tokens + prefixTokens;

      // P13: the estimate is a heuristic, so the BUDGET is calibrated by the
      // per-session factor learned from the provider's real usage
      // (token-calibration.ts) — applied once at resolveContextBudget above,
      // which is the single source both this trigger and the trim derive
      // from. Do not multiply the factor into the comparison here: the budget
      // is already stated in honest-estimate space, and double calibration
      // would square the correction. Related: the synchronous `compressContext`
      // keeps its own nominal-estimate threshold, so when a factor > 1 fires
      // this trigger early, the sync call can still come back empty (no LLM
      // cost) and real compression lands at the nominal threshold; only the
      // prewarmed-pending path skips that internal check by construction (the
      // prewarm band already validated it).
      recordContextEstimate(sessionKey, estimatedTokens);
      // The DeepSeek profile's keepRecent clamp is shared by the real trigger
      // and the prewarm so a pending summary's cut point matches what the sync
      // path would have produced.
      const keepRecentTokens =
        cacheProfile === 'deepseek'
          ? Math.min(compressCfg.config.keepRecentTokens, 4000)
          : compressCfg.config.keepRecentTokens;
      // Kernel M2 `context.compact` in judged mode: the prune is a real-trigger
      // decision the prewarm deliberately does not make, so judged sessions
      // neither prewarm nor consume a pending — the synchronous path below
      // runs judgedPrune and (if needed) the summary over the pruned set.
      const judgedCompactActive = options.judgeGet?.()?.section.features.compact === 'judged';

      // ── P3: pre-warm band ("compute early, use later") ──
      // Same band semantics as the trigger, on the calibrated estimate: inside
      // it there is nothing to do NOW, but the threshold is close, so the
      // (multi-second) aux-LLM summary runs in the background and is parked in
      // `pendingCompressionBySession`. The trigger threshold and its timing are
      // unchanged (R4) — only the latency of the compressing build improves.
      // No pending / no in-flight start; a trigger while one is in flight falls
      // through to the synchronous path below.
      if (
        estimatedTokens > 0.8 * triggerThreshold &&
        estimatedTokens <= triggerThreshold &&
        !judgedCompactActive &&
        !state.pendingCompressionBySession.has(nsSessionKey) &&
        !state.prewarmInFlightBySession.has(nsSessionKey)
      ) {
        startCompressionPrewarm({
          state,
          nsSessionKey,
          sessionKey,
          gen: state.spliceGenerationBySession.get(nsSessionKey) ?? 0,
          messages: result as any,
          messageWindow,
          reserveTokens: compressCfg.config.reserveTokens,
          keepRecentTokens,
          mainModelRef: compressCfg.mainModelRef,
          globalFallbackRefs: compressCfg.globalFallbackRefs,
          compressModelRef: compressCfg.compressModelRef,
          compressFallbackRefs: compressCfg.compressFallbackRefs,
          apiKeys: compressCfg.apiKeys,
          baseUrls: compressCfg.baseUrls,
          baseUrl: compressCfg.baseUrl,
          previousSummary: state.lastCompressionSummaryBySession.get(nsSessionKey),
          logger: options?.logger,
        });
      }

      if (estimatedTokens > triggerThreshold) {
        // Consume or discard the pending summary: an APPLIED one is spent, and
        // an invalid one (the transcript moved past its identity anchor — a
        // judged prune, another rewrite) must never be reused.
        const pending = state.pendingCompressionBySession.get(nsSessionKey);
        const pendingValid =
          pending !== undefined &&
          pending.cutPoint > 0 &&
          pending.cutPoint <= result.length &&
          result[pending.cutPoint - 1] === pending.lastMessageRef &&
          // A splice since the prewarm (judged prune, sync compression) means
          // the summary no longer describes this transcript region — even if
          // the identity anchor survived the rewrite by coincidence.
          pending.gen === (state.spliceGenerationBySession.get(nsSessionKey) ?? 0);
        state.pendingCompressionBySession.delete(nsSessionKey);
        let compressResult: CompressContextOutput;
        if (pending && pendingValid && !judgedCompactActive) {
          // The prewarmed summary stands in for the sync LLM call: same
          // summary-message shape, same splice/persist path below, and the
          // threshold timing is exactly what it would have been — only the
          // LLM latency is gone.
          compressResult = {
            summaryMessage: buildCompressionSummaryMessage(pending.summary),
            compressedIndex: pending.cutPoint,
            summary: pending.summary,
          };
          options?.logger?.info(
            {
              sessionKey,
              cutPoint: pending.cutPoint,
              prewarmedAt: pending.at,
            },
            'Context compression consumed the prewarmed summary',
          );
        } else {
          compressResult = await compressContext({
            messages: result as any,
            contextWindow: messageWindow,
            settings: {
              reserveTokens: compressCfg.config.reserveTokens,
              keepRecentTokens,
            },
            sessionKey,
            mainModelRef: compressCfg.mainModelRef,
            globalFallbackRefs: compressCfg.globalFallbackRefs,
            compressModelRef: compressCfg.compressModelRef,
            compressFallbackRefs: compressCfg.compressFallbackRefs,
            apiKeys: compressCfg.apiKeys,
            baseUrls: compressCfg.baseUrls,
            baseUrl: compressCfg.baseUrl,
            previousSummary: state.lastCompressionSummaryBySession.get(nsSessionKey),
            // Kernel M2 `context.compact`: judged pre-compaction prune — only
            // with `features.compact: 'judged'` (the point mode is gated inside
            // the hook; default 'llm' passes undefined → current behavior).
            judgedPrune: judgedCompactActive
              ? (oldMessages: any[]) =>
                  judgeContextCompactPrune({
                    oldMessages,
                    messageCount: result.length,
                    taskHint: getTurnTaskHint(sessionKey),
                    sessionId: sessionKey,
                  }).then((r) => (r.keptMessages ? { keptMessages: r.keptMessages } : undefined))
              : undefined,
            logger: options?.logger,
          });
        }

        try {
          if (compressResult.pruned && compressResult.prunedMessages) {
            // Judged prune alone cleared the watermark — splice the PRUNED
            // messages in (no summary message exists for this pass). Identity
            // filtering against the transcript keeps the same message objects.
            const pruned = compressResult.prunedMessages;
            const tokensBefore = estimateTokensCached(result);
            result.length = 0;
            result.push(...pruned);
            const transcriptKept = messages.filter((m: any) => pruned.indexOf(m) !== -1);
            messages.length = 0;
            messages.push(...transcriptKept);
            options?.onCompressed?.(messages);
            compressedThisCall = true;
            state.lastCompressedIndexBySession.set(nsSessionKey, result.length);
            bumpSpliceGeneration(state, nsSessionKey);
            options?.logger?.info(
              {
                sessionKey,
                newCount: result.length,
                tokensBefore,
                tokensAfter: estimateTokensCached(result),
              },
              'Context compacted by judged prune (no summary)',
            );
          } else if (compressResult.summaryMessage && compressResult.compressedIndex > 0) {
            // P2: the summary covers the SNAPSHOT it was computed from, so the
            // coverage timestamp is the LAST COMPRESSED MESSAGE's time, not the
            // persistence instant — rows written while the summary LLM was
            // running must stay discoverable by the cold-recovery `Since` read.
            // Captured before the splice below drops those messages.
            const lastCompressedAt = Number(result[compressResult.compressedIndex - 1]?.timestamp);
            const coveredThroughMs =
              Number.isFinite(lastCompressedAt) && lastCompressedAt > 0
                ? lastCompressedAt
                : Date.now();
            const recentMessages = result.slice(compressResult.compressedIndex);
            const originalCount = result.length;
            const tokensBefore = estimateTokensCached(result);
            result.length = 0;
            result.push(compressResult.summaryMessage, ...recentMessages);
            // Compact the caller's transcript in place (uses the pre-injection
            // messages so injected context blocks — date, memories, canvas —
            // never leak into the transcript) and notify the owner via
            // onCompressed so agent state is updated too. Otherwise every LLM
            // call in this turn re-compresses the same old messages and
            // persistence keeps the full history.
            const transcriptRecent = messages.slice(compressResult.compressedIndex);
            messages.length = 0;
            messages.push(compressResult.summaryMessage, ...transcriptRecent);
            options?.onCompressed?.(messages);
            compressedThisCall = true;
            state.lastCompressedIndexBySession.set(nsSessionKey, result.length);
            bumpSpliceGeneration(state, nsSessionKey);
            if (compressResult.summary) {
              state.lastCompressionSummaryBySession.set(nsSessionKey, compressResult.summary);
              try {
                options?.persistContextSummary?.({
                  summary: compressResult.summary,
                  coveredThroughMs,
                });
              } catch (err) {
                options?.logger?.warn(
                  { sessionKey, err: err instanceof Error ? err.message : String(err) },
                  'Compression summary persistence failed — in-memory summary still applies',
                );
              }
            } else if (
              options?.offloadConfig?.enabled &&
              options?.offloadStore &&
              compressResult.truncatedMessages?.length
            ) {
              // P12: hard-truncation fallback — archive what was dropped so the
              // loss is recoverable, and tell the model where it went. Trailing
              // block, not a splice: cache-safe channel for per-turn content.
              try {
                const archivePath = await archiveTruncatedFallback({
                  sessionKey,
                  sessionDirPath: options.offloadStore.getSessionDirPath(sessionKey),
                  truncatedMessages: compressResult.truncatedMessages,
                  logger: options?.logger,
                });
                if (archivePath) {
                  appendTrailing(
                    `\n\n<archived_truncated_context>\n[summarization failed — the dropped earlier conversation was archived to ${archivePath} for manual recovery]\n</archived_truncated_context>`,
                  );
                  options?.logger?.info(
                    {
                      sessionKey,
                      archivePath,
                      droppedMessages: compressResult.truncatedMessages.length,
                    },
                    'Truncated context archived after hard-truncation fallback',
                  );
                }
              } catch (err) {
                options?.logger?.warn(
                  { sessionKey, err: err instanceof Error ? err.message : String(err) },
                  'Truncated-context archival failed — continuing without the archive block',
                );
              }
            }
            options?.logger?.info(
              {
                sessionKey,
                originalCount,
                newCount: result.length,
                compressedIndex: compressResult.compressedIndex,
                tokensBefore,
                tokensAfter: estimateTokensCached(result),
              },
              'Context compressed',
            );
          }
        } catch (err) {
          options?.logger?.warn(
            {
              sessionKey,
              err: err instanceof Error ? err.message : String(err),
            },
            'Context compression failed, falling back to hard truncation',
          );
        }
      }
    }

    // Bound the request: token budget first (what the provider charges and
    // limits), the entry count only as a guardrail, and never the turn being
    // answered. `pinnedTrimStart` is closure state, so a runtime keeps one
    // boundary for its whole turn instead of sliding it on every tool cycle.
    // Must also preserve tool_calls ↔ toolResult pairing: DeepSeek and other
    // strict providers reject orphaned tool results.
    let outbound = result;
    const systemMsg = result[0]?.role === 'system' ? result[0] : null;
    const nonSystem = systemMsg ? result.slice(1) : result;
    if (compressedThisCall) {
      pinnedTrimStart = 0;
      recordContextTurn({
        sessionId: sessionKey ?? nsSessionKey,
        transcriptMessages: result.length,
        sentMessages: result.length,
        tokens: estimateTokensCached(result),
        budgetTokens: contextBudget.tokens,
        trimmed: false,
      });
      options?.logger?.debug(
        { sessionId: sessionKey, transcriptMessages: result.length },
        'context window left to the compressor (it bounded this transcript)',
      );
    }
    const plan = compressedThisCall
      ? undefined
      : planTrim({
          messages: nonSystem,
          budget: contextBudget,
          pinnedStart: pinnedTrimStart,
          currentTurnStart: currentTurnStart(nonSystem),
          maxMessages,
        });
    if (plan) {
      pinnedTrimStart = plan.start;
      recordContextTurn({
        sessionId: sessionKey ?? nsSessionKey,
        transcriptMessages: result.length,
        sentMessages: nonSystem.length - plan.start + (systemMsg ? 1 : 0),
        tokens: plan.keptTokens,
        budgetTokens: plan.budgetTokens,
        trimmed: plan.start > 0,
      });
    }
    if (plan?.repinned) {
      options?.logger?.debug(
        {
          sessionId: sessionKey,
          transcriptMessages: result.length,
          pinnedFrom: plan.start,
          keptTokens: plan.keptTokens,
          budgetTokens: plan.budgetTokens,
          cutIntoCurrentTurn: plan.cutIntoCurrentTurn,
        },
        'context window re-pinned — one re-billed request, then warm again',
      );
    }
    if (plan?.guardrailForced) {
      // P9: the entry-count guardrail overrode the token budget — the window
      // now covers MORE tokens than the budget allows, so the next round will
      // find the pin invalid and re-pin (one extra re-bill per guardrail
      // event). Observation only; if real traffic shows this, the reviewed
      // remedy is a `max(budgetStart, count - max)` compromise.
      options?.logger?.debug(
        {
          sessionId: sessionKey,
          budgetStart: plan.budgetStart,
          forcedStart: plan.start,
          maxMessages,
        },
        'entry-count guardrail forced the trim past the token budget',
      );
    }
    if (plan && plan.start > 0) {
      const trimStart = plan.start;
      let trimmed = nonSystem.slice(trimStart);

      // Drop leading orphaned tool results (their tool_calls was trimmed off)
      while (trimmed.length > 0 && trimmed[0]?.role === 'toolResult') {
        trimmed = trimmed.slice(1);
      }
      // Drop trailing orphaned tool_calls (their tool results were trimmed)
      while (trimmed.length > 0 && trimmed[trimmed.length - 1]?.role === 'assistant') {
        const lastContent = trimmed[trimmed.length - 1]!.content;
        if (!Array.isArray(lastContent) || !lastContent.some((b) => b.type === 'toolCall')) break;
        trimmed = trimmed.slice(0, -1);
      }

      // Inject offload index for tool results that were trimmed away
      const offloadCfg = options?.offloadConfig;
      if (offloadCfg?.enabled && options?.offloadStore && sessionKey && trimStart > 0) {
        try {
          const records = options.offloadStore.getSessionRecords(sessionKey);
          if (records.length > 0) {
            const sessionDir = options.offloadStore.getSessionDirPath(sessionKey);
            const preserveCount = offloadCfg.preserveInMessages ?? 0;
            const injectableRecords =
              preserveCount > 0
                ? records.slice(0, Math.max(0, records.length - preserveCount))
                : records;
            const maxRefs = Math.max(1, offloadCfg.maxRefsInContext);
            const trimmedRecords = injectableRecords
              .filter((r) => r.seq <= trimStart)
              .slice(-maxRefs);
            const lines = trimmedRecords.map((r) => {
              const icon = r.status === 'error' ? '❌' : '✅';
              return `${icon} [${r.nodeId}] ${r.summary || r.toolName} | ${sessionDir}/${r.refPath}`;
            });
            if (lines.length > 0) {
              // Trailing block, not a splice into the first user message: the
              // early message is what a prefix cache anchors on (see the note
              // where `trailingBlocks` is declared).
              appendTrailing(
                `\n\n<archived_tool_results>\n[archived earlier tool results — restore one with file_read]\n${neutralizePromptTags(lines.join('\n'))}\n</archived_tool_results>`,
              );
            }
          }
        } catch {
          options?.logger?.debug(
            'Offload index injection failed — continuing without offload hints',
          );
        }
      }

      options?.logger?.debug(
        {
          sessionId: sessionKey,
          transcriptMessages: result.length,
          sent: trimmed.length,
          dropped: trimStart,
          budgetTokens: plan.budgetTokens,
          keptTokens: plan.keptTokens,
        },
        'context trimmed to the window',
      );
      outbound = systemMsg ? [systemMsg, ...trimmed] : trimmed;
    } else {
      outbound = result;
    }

    // Single exit: every lane above either recorded its block here or already
    // set `degraded`, so this is the one place the turn's facts are emitted.
    reportTurnInjection(state, injection, nsSessionKey, sessionKey);
    // Prefix fingerprint (cache-head.ts): the head covers system + declarations,
    // this covers the replayed MESSAGE CHAIN, which is where the trim window and
    // compaction act. The relay anchors a cache entry on `[system] + the first
    // message`, so a window that slid is a full re-bill even with an identical
    // head. Observation only — `outbound` is returned untouched.
    try {
      // Keyed by the SESSION id, not the agent-namespaced injection scope: the
      // consumer is `event-bridge`, which only has the head fingerprint's
      // session (`rememberHead`/`noteTurnCacheUsage`/`forgetHead` are all keyed
      // by it). Using nsSessionKey here left the dirty flag on a key nobody
      // reads, so a real prefix rewrite was reported as a provider miss. The
      // cold-rebuild flag is consumed under the SAME key it was marked under.
      const fingerprintKey = sessionKey ?? nsSessionKey;
      const coldRebuilt = consumeColdRebuild(fingerprintKey);
      const change = rememberPrefix(computePrefixFingerprint(fingerprintKey, outbound));
      if (coldRebuilt) {
        // P6: a rebuilt transcript's first build is a FIDELITY CHECK of the
        // replay against the pre-rebuild prompt, not a normal turn — the first
        // request re-bills regardless (a rebuild IS a head change), so the
        // reading is informational and never the `cache prefix changed` warn.
        options?.logger?.info(
          {
            sessionId: sessionKey,
            sharedMessages: change?.sharedMessages ?? 0,
            sharedChars: change?.sharedChars ?? 0,
            firstDiffIndex: change?.firstDiffIndex,
            anchorChanged: change?.anchorChanged ?? false,
            // No change recorded means there was nothing to compare against;
            // otherwise identical means rememberPrefix found no divergence
            // inside the overlap — the prefix bytes match.
            prefixIdentical: change === undefined || change.firstDiffIndex === undefined,
          },
          'replay fidelity: first build after a cold rebuild compared against the pre-rebuild prompt',
        );
      } else if (
        change &&
        !change.tailReplaced &&
        (change.firstDiffIndex !== undefined || change.anchorChanged)
      ) {
        options?.logger?.warn(
          {
            sessionId: sessionKey,
            firstDiffIndex: change.firstDiffIndex,
            previousRole: change.previousRole,
            currentRole: change.currentRole,
            anchorChanged: change.anchorChanged,
            sharedMessages: change.sharedMessages,
            sharedChars: change.sharedChars,
            // Names the message that moved, so a window shift is identifiable
            // from the log alone: role plus a content prefix at the divergence.
            changedAt: change.firstDiffIndex,
            previousPreview: change.previousPreview,
            currentPreview: change.currentPreview,
            totalChars: change.totalChars,
            cacheableShare: Number(
              ((change.sharedChars / Math.max(1, change.totalChars)) * 100).toFixed(1),
            ),
          },
          'cache prefix changed — the replayed prompt diverged before the end of the turn',
        );
      }
    } catch (err) {
      options?.logger?.debug({ err }, 'cache prefix fingerprint failed');
    }
    // The turn's per-build context goes in ONE trailing user message: the leading
    // messages stay byte-identical to the transcript, so the provider's prefix
    // cache keeps every one of them. The transcript itself is never mutated.
    if (trailingBlocks.length > 0) {
      outbound = [
        ...outbound,
        {
          role: 'user',
          content: trailingBlocks,
          injected: true,
          timestamp: Date.now(),
        } as any,
      ];
    }
    return outbound;
  };
}
