/**
 * Cache-head fingerprint — the observability the prefix cache never had.
 *
 * Provider prefix caches match the *head* of a request byte for byte: the
 * leading system message (system prompt) plus the tool declarations, which
 * OpenAI-compatible APIs serialize before every message. The gateway caches
 * one runtime per session and reuses the Agent across turns, so a warm
 * session's head is stable by construction; it is re-rendered from live state
 * only at Agent construction — the cold paths (process restart, idle/TTL or
 * LRU eviction, MCP tool-set invalidation, unresumable turn) and the per-turn
 * channel-override rebuild (`agent-service.ts` re-creates the Agent to apply
 * the turn's judged overrides while carrying the messages over). A render
 * normally reproduces the same bytes; the fingerprint below is what names the
 * construction where it did not.
 *
 * When one byte of it differs, every token after it is billed at full price —
 * `cacheRead` drops to 0 while the conversation itself is unchanged. That is
 * indistinguishable, from usage numbers alone, from a provider that dropped the
 * cache. This module makes the difference visible: it hashes exactly what the
 * head will contain, remembers the previous turn's hash per session, and
 * reports which tools entered or left the declaration block.
 *
 * Nothing here mutates the request; it only observes.
 */

import { createHash } from 'node:crypto';
import type { Agent } from '../pi-mono/agent/agent.js';
import type { AgentTool } from '../pi-mono/agent/types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface HeadFingerprint {
  /** Short sha1 over the head bytes: system prompt + ordered declarations. */
  hash: string;
  sessionId: string;
  /** Characters of the leading system message. */
  sysPromptChars: number;
  /** Characters of the serialized declarations (the cache-sensitive part). */
  toolChars: number;
  /** Declaration names in provider order — a changed order is a changed head. */
  tools: string[];
}

export interface HeadChange {
  previous: HeadFingerprint;
  added: string[];
  removed: string[];
  sysPromptCharsDelta: number;
  toolCharsDelta: number;
  /** True when the tool array is identical (names, order and schemas). */
  toolsStable: boolean;
}

/** One declaration, shape-compatible with what the provider serializes. */
interface ToolDeclaration {
  name: string;
  description?: string;
  parameters?: unknown;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Fingerprint of the agent currently being built (per runtime). */
const byAgent = new WeakMap<object, HeadFingerprint>();

/** Previous fingerprint per session, bounded — one entry per live chat. */
const previousBySession = new Map<string, HeadFingerprint>();
const MAX_SESSIONS = 200;

/**
 * What the provider billed the previous turns of this session, so a 0% can be
 * classified instead of guessed at.
 */
interface TurnCacheMemory {
  head: string;
  cacheRead: number;
  promptTokens: number;
}

const lastTurnBySession = new Map<string, TurnCacheMemory>();

/** Previous provider-visible message chain per session. */
const lastPrefixBySession = new Map<string, PrefixFingerprint>();
/** Session whose prefix was rewritten since the last usage read. */
const prefixDirtyBySession = new Map<string, boolean>();
/** Last classified reading per session (persisted into message metadata). */
const lastReadingBySession = new Map<string, CacheReading>();

/**
 * Verdict for one turn's cache reading.
 *
 * - `cold-start`     — first turn of this session in this process.
 * - `head-changed`   — the head differs from the previous turn: a full re-bill
 *                      is expected and is a CLIENT-side cost.
 * - `prefix-changed` — the head is identical but a message inside the replayed
 *                      chain was rewritten or dropped: also CLIENT-side, and
 *                      the `cache prefix changed` log names the index.
 * - `provider-miss`  — same head and an untouched prefix, this turn read nothing,
 *                      the previous turn read a cached prefix: the provider
 *                      dropped it. Not fixable here, and must not be chased in
 *                      the prompt.
 * - `warm`           — hit, or nothing to hit yet.
 */
export type TurnCacheVerdict =
  'cold-start' | 'head-changed' | 'prefix-changed' | 'provider-miss' | 'warm';

export function noteTurnCacheUsage(
  fingerprint: HeadFingerprint,
  usage: { cacheRead: number; input: number; cacheWrite?: number },
  prefixDirty = false,
): TurnCacheVerdict {
  const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  const previous = lastTurnBySession.get(fingerprint.sessionId);
  lastTurnBySession.delete(fingerprint.sessionId);
  lastTurnBySession.set(fingerprint.sessionId, {
    head: fingerprint.hash,
    cacheRead: usage.cacheRead ?? 0,
    promptTokens,
  });
  if (lastTurnBySession.size > MAX_SESSIONS) {
    const oldest = lastTurnBySession.keys().next();
    if (!oldest.done) lastTurnBySession.delete(oldest.value);
  }
  const verdict: TurnCacheVerdict = !previous
    ? 'cold-start'
    : previous.head !== fingerprint.hash
      ? 'head-changed'
      : prefixDirty
        ? 'prefix-changed'
        : (usage.cacheRead ?? 0) === 0 && previous.cacheRead > 0
          ? 'provider-miss'
          : 'warm';
  // Remembered so the persisted message metadata can carry the conclusion, not
  // just the head: history holds thousands of rows and the log file does not
  // rotate, so a past 0% has to be answerable from the database.
  const reading: CacheReading = {
    head: fingerprint.hash,
    verdict,
    input: usage.input ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheHitRate: Number((((usage.cacheRead ?? 0) / Math.max(1, promptTokens)) * 100).toFixed(1)),
  };
  lastReadingBySession.delete(fingerprint.sessionId);
  lastReadingBySession.set(fingerprint.sessionId, reading);
  if (lastReadingBySession.size > MAX_SESSIONS) {
    const oldest = lastReadingBySession.keys().next();
    if (!oldest.done) lastReadingBySession.delete(oldest.value);
  }
  // Window bookkeeping for the provider-miss alert (see map docs): every
  // verdict enters the window, the window slides, and the alert is armed
  // again only once the misses have slid back out.
  {
    const window = providerMissWindowBySession.get(fingerprint.sessionId) ?? {
      verdicts: [],
      alerted: false,
    };
    window.verdicts.push(verdict);
    if (window.verdicts.length > PROVIDER_MISS_WINDOW) window.verdicts.shift();
    providerMissWindowBySession.set(fingerprint.sessionId, window);
    if (providerMissWindowBySession.size > MAX_SESSIONS) {
      const oldest = providerMissWindowBySession.keys().next();
      if (!oldest.done) providerMissWindowBySession.delete(oldest.value);
    }
  }
  return verdict;
}

/** The last classified reading of a session, for persistence. */
export interface CacheReading {
  head: string;
  verdict: TurnCacheVerdict;
  input: number;
  cacheRead: number;
  cacheHitRate: number;
}

export function getLastCacheReading(sessionId: string): CacheReading | undefined {
  return lastReadingBySession.get(sessionId);
}

// ---------------------------------------------------------------------------
// Health snapshot (review 2026-12-07 #P10)
// ---------------------------------------------------------------------------

const ALL_VERDICTS: readonly TurnCacheVerdict[] = [
  'cold-start',
  'head-changed',
  'prefix-changed',
  'provider-miss',
  'warm',
];

/** Aggregate over every session's retained last reading. */
export interface CacheVerdictSnapshot {
  /** Sessions with a retained last reading. */
  sessions: number;
  /** How many sessions' last turn fell into each verdict. */
  verdicts: Record<TurnCacheVerdict, number>;
  /** Mean of the sessions' last `cacheHitRate` (0 when no readings). */
  avgCacheHitRate: number;
  /** Sessions currently on a ≥2 consecutive `provider-miss` streak — the
   *  provider dropped their cache twice or more in a row. Not fixable
   *  client-side; surfaced so the operator sees it without log diving. */
  providerMissStreakSessions: number;
}

/**
 * Recent verdicts per session, for the provider-miss alert (review
 * 2026-12-07). A strict streak cannot work: with the current classification a
 * second consecutive zero-read is `warm` ("cold backend"), so `provider-miss`
 * can never repeat back-to-back — a relay that re-caches between evictions
 * produces miss/warm alternation, which is exactly the pattern worth
 * alerting on. The signal is therefore MISSES WITHIN A WINDOW: ≥2 in the last
 * {@link PROVIDER_MISS_WINDOW} readings means the provider is dropping this
 * session's entry repeatedly. `warm` does not clear the window — it is what
 * makes alternation visible; the window slides instead. Cleared with the
 * rest of the session state in `forgetHead`.
 */
const PROVIDER_MISS_WINDOW = 6;
const providerMissWindowBySession = new Map<
  string,
  { verdicts: TurnCacheVerdict[]; alerted: boolean }
>();

/** Misses within the window that count as an alert, not a blip. */
export const PROVIDER_MISS_ALERT_STREAK = 2;

/**
 * The verdict distribution the log and message metadata only hold per turn,
 * aggregated for `/api/health`. Read-only over `lastReadingBySession` — the
 * same bounded map the per-turn classification writes.
 */
export function getCacheVerdictSnapshot(): CacheVerdictSnapshot {
  const verdicts = Object.fromEntries(ALL_VERDICTS.map((v) => [v, 0])) as Record<
    TurnCacheVerdict,
    number
  >;
  let hitRateSum = 0;
  for (const reading of lastReadingBySession.values()) {
    verdicts[reading.verdict] += 1;
    hitRateSum += reading.cacheHitRate;
  }
  let providerMissStreakSessions = 0;
  for (const window of providerMissWindowBySession.values()) {
    if (countWindowMisses(window) >= PROVIDER_MISS_ALERT_STREAK) providerMissStreakSessions += 1;
  }
  const sessions = lastReadingBySession.size;
  return {
    sessions,
    verdicts,
    avgCacheHitRate: sessions > 0 ? Number((hitRateSum / sessions).toFixed(1)) : 0,
    providerMissStreakSessions,
  };
}

function countWindowMisses(window: { verdicts: TurnCacheVerdict[] }): number {
  return window.verdicts.filter((v) => v === 'provider-miss').length;
}

/**
 * Whether this turn just pushed the session to the alert threshold — the one
 * moment an operator-facing warn line is worth writing. Returns the miss
 * count the first time it reaches {@link PROVIDER_MISS_ALERT_STREAK}; later
 * turns return undefined until the window has slid the misses out (count
 * back to 0), which re-arms the alert for a new episode.
 */
export function consumeProviderMissAlert(sessionId: string): number | undefined {
  const window = providerMissWindowBySession.get(sessionId);
  if (!window) return undefined;
  const misses = countWindowMisses(window);
  if (misses >= PROVIDER_MISS_ALERT_STREAK) {
    if (window.alerted) return undefined;
    window.alerted = true;
    return misses;
  }
  if (misses === 0 && window.alerted) window.alerted = false;
  return undefined;
}

// ---------------------------------------------------------------------------
// Computation
// ---------------------------------------------------------------------------

/**
 * The declarations the provider actually receives: deferred tools stay out of
 * the head until a transcript system message declares them, so a per-turn
 * change in the deferred catalog is NOT a head change. Order is preserved —
 * it is part of the bytes.
 */
export function declarableTools(tools: readonly AgentTool[]): ToolDeclaration[] {
  const out: ToolDeclaration[] = [];
  for (const tool of tools) {
    if ((tool as { deferred?: boolean }).deferred) continue;
    out.push({
      name: String(tool.name ?? ''),
      description: tool.description,
      parameters: tool.parameters,
    });
  }
  return out;
}

export function computeHeadFingerprint(
  sessionId: string,
  systemPrompt: string,
  tools: readonly AgentTool[],
): HeadFingerprint {
  const declarations = declarableTools(tools);
  let serialized = '';
  try {
    serialized = JSON.stringify(declarations);
  } catch {
    // A schema that cannot serialize still has to produce a stable hash.
    serialized = declarations.map((d) => d.name).join('\u0000');
  }
  const hash = createHash('sha1')
    .update(systemPrompt)
    .update('\u0000')
    .update(serialized)
    .digest('hex')
    .slice(0, 16);
  return {
    hash,
    sessionId,
    sysPromptChars: systemPrompt.length,
    toolChars: serialized.length,
    tools: declarations.map((d) => d.name),
  };
}

// ---------------------------------------------------------------------------
// Memory + diff
// ---------------------------------------------------------------------------

/**
 * Record `current` as the session's head and diff it against the previous turn.
 *
 * Returns `undefined` when the session has no earlier fingerprint (first turn,
 * restart, child agent) — there is nothing to compare against, so callers must
 * not report a "change" for it.
 */
export function rememberHead(current: HeadFingerprint): HeadChange | undefined {
  const previous = previousBySession.get(current.sessionId);
  previousBySession.delete(current.sessionId);
  previousBySession.set(current.sessionId, current);
  if (previousBySession.size > MAX_SESSIONS) {
    const oldest = previousBySession.keys().next();
    if (!oldest.done) previousBySession.delete(oldest.value);
  }
  if (!previous) return undefined;

  const before = new Set(previous.tools);
  const after = new Set(current.tools);
  const toolsStable =
    previous.toolChars === current.toolChars &&
    previous.tools.length === current.tools.length &&
    previous.tools.every((name, i) => name === current.tools[i]);

  return {
    previous,
    added: current.tools.filter((name) => !before.has(name)),
    removed: previous.tools.filter((name) => !after.has(name)),
    sysPromptCharsDelta: current.sysPromptChars - previous.sysPromptChars,
    toolCharsDelta: current.toolChars - previous.toolChars,
    toolsStable,
  };
}

/**
 * Tools unlocked MID-TURN, per session, for the one-time log that explains a
 * re-bill the head fingerprint cannot see.
 *
 * The factory renders the head once per turn (system prompt + the turn's
 * initial declarations) and hashes that. The agent loop then unlocks deferred
 * tools during the turn by pushing a system message carrying `toolsAdded`, and
 * the NEXT request declares them — so the wire head no longer matches the
 * hashed one. Tool declarations serialize BEFORE the messages, so this is a
 * full re-bill of the whole prompt, and without this record it is invisible:
 * `rememberHead` compared the factory's renders, both of which were identical.
 *
 * One log line per unlock, not per request: the chain keeps the `toolsAdded`
 * message forever, so a set that is recomputed on every build would otherwise
 * write a warn line per LLM call for the rest of the session. Cleared with the
 * rest of the turn-scoped state so a tool unlocked in a later turn is reported
 * again.
 */
const loggedUnlocksBySession = new Map<string, Set<string>>();

/**
 * Record the transcript's unlocked tool names, returning the ones that are new
 * to this turn's log (the caller writes the line for those, and only those).
 */
export function noteMidTurnUnlocks(sessionId: string, names: readonly string[]): string[] {
  if (!sessionId) return [];
  const logged = loggedUnlocksBySession.get(sessionId) ?? new Set<string>();
  const added: string[] = [];
  for (const name of names) {
    if (!name || logged.has(name)) continue;
    logged.add(name);
    added.push(name);
  }
  if (added.length > 0) {
    loggedUnlocksBySession.delete(sessionId);
    loggedUnlocksBySession.set(sessionId, logged);
    if (loggedUnlocksBySession.size > MAX_SESSIONS) {
      const oldest = loggedUnlocksBySession.keys().next();
      if (!oldest.done) loggedUnlocksBySession.delete(oldest.value);
    }
  }
  return added;
}

/** Forget the session's unlock log (turn boundaries, /clear, eviction). */
export function forgetMidTurnUnlocks(sessionId: string): void {
  loggedUnlocksBySession.delete(sessionId);
}

/**
 * Forget a session's head-side memory (idle/TTL eviction, /clear).
 *
 * `keepPrefix` is for the REBUILD paths (runtime eviction, MCP tool-set
 * invalidation): the next turn replays the transcript from the database, and
 * comparing that replay against the evicted runtime's last prefix fingerprint
 * is exactly the replay-fidelity check (`prefix-changed` names the diverging
 * message). A full forget would make the rebuild's first request report
 * nothing, so a lossy replay would be invisible. Head-side state is dropped in
 * both modes — after an eviction a head diff is meaningless (the runtime was
 * re-rendered from live config), and `noteTurnCacheUsage` already treats a
 * missing previous reading as `cold-start` instead of a false provider miss.
 */
export function forgetHead(sessionId: string, opts: { keepPrefix?: boolean } = {}): void {
  previousBySession.delete(sessionId);
  lastTurnBySession.delete(sessionId);
  lastReadingBySession.delete(sessionId);
  providerMissWindowBySession.delete(sessionId);
  loggedUnlocksBySession.delete(sessionId);
  if (opts.keepPrefix) {
    // The dirty flag belongs to the OLD runtime's writes — a stale flag would
    // misclassify the rebuilt session's first reading, so it goes too.
    prefixDirtyBySession.delete(sessionId);
    return;
  }
  forgetPrefix(sessionId);
}

// ---------------------------------------------------------------------------
// Cold-rebuild marking (replay fidelity)
// ---------------------------------------------------------------------------

/**
 * Sessions whose runtime was rebuilt from the database and whose next prompt
 * build is therefore a FIDELITY CHECK of the replay, not a normal turn.
 *
 * Set by agent-service right before the rebuilt runtime is created; consumed
 * by the transform's prefix-fingerprint block, which reports the diff as an
 * informational replay-fidelity reading instead of a cache warning.
 */
const coldRebuiltBySession = new Map<string, true>();

/** Mark that this session's next prompt build replays a rebuilt transcript. */
export function markColdRebuild(sessionId: string): void {
  if (!sessionId) return;
  coldRebuiltBySession.delete(sessionId);
  coldRebuiltBySession.set(sessionId, true);
  if (coldRebuiltBySession.size > MAX_SESSIONS) {
    const oldest = coldRebuiltBySession.keys().next();
    if (!oldest.done) coldRebuiltBySession.delete(oldest.value);
  }
}

/** Whether the session's next build is a post-rebuild fidelity check (once). */
export function consumeColdRebuild(sessionId: string): boolean {
  const marked = coldRebuiltBySession.get(sessionId) === true;
  coldRebuiltBySession.delete(sessionId);
  return marked;
}

// ---------------------------------------------------------------------------
// Prefix fingerprint (the message chain)
// ---------------------------------------------------------------------------

/**
 * What a provider actually caches is `[system] + the message chain`, not just
 * the declaration block. The relay this gateway talks to anchors an entry on
 * `[system] + the FIRST user message` (documented in `context-transform.ts`),
 * so a divergence inside that first turn drops the hit to 0 while a divergence
 * at a later message boundary keeps every leading message cached.
 *
 * Only the provider-visible fields are hashed: a message carries bookkeeping
 * (`timestamp`, `usage`, response ids) that never reaches the wire, and
 * hashing those would report a prefix change on a replay of identical text.
 */
const VOLATILE_MESSAGE_KEYS = new Set([
  'timestamp',
  'id',
  'usage',
  'stopReason',
  'responseId',
  'responseModel',
  'rawStopReason',
  'durationMs',
  'thinkingLevel',
  'provider',
  'model',
  'api',
  'diagnostics',
]);

/**
 * Serialized form per message object.
 *
 * The fingerprint runs once per LLM call, and a tool-heavy turn makes dozens of
 * calls over the same message objects (only the tail changes), so memoizing by
 * identity keeps the cost of a turn at one serialization per message instead of
 * one per message per call — the difference between ~20 MB and ~500 KB of
 * string work on a 40-cycle turn.
 *
 * This assumes messages are immutable once created, which the rest of the
 * pipeline already assumes (`estimateMessageTokensCached` memoizes the same
 * way): the agent loop pushes new objects and replaces arrays, it never edits a
 * message in place.
 */
const serializedByMessage = new WeakMap<object, string>();

/** How many leading messages keep a content preview (memory bound). */
const PREVIEW_LIMIT = 16;

function stableMessage(message: unknown): string {
  if (message && typeof message === 'object') {
    const cached = serializedByMessage.get(message);
    if (cached !== undefined) return cached;
    const serialized = serializeMessage(message);
    serializedByMessage.set(message, serialized);
    return serialized;
  }
  return serializeMessage(message);
}

function serializeMessage(message: unknown): string {
  try {
    return JSON.stringify(message, (key, value) =>
      VOLATILE_MESSAGE_KEYS.has(key) ? undefined : value,
    );
  } catch {
    return String(message);
  }
}

export interface PrefixFingerprint {
  sessionId: string;
  /** One hash per message, in order. */
  hashes: string[];
  /** Roles, for naming the message that broke the prefix. */
  roles: string[];
  /** Short previews ("role: first chars") for naming the diverging message. */
  previews: string[];
  /** Provider-visible characters per message (for the shared-prefix estimate). */
  chars: number[];
  /** Hash of the anchor pair: system message + first non-system message. */
  anchor: string;
}

export interface PrefixChange {
  /** Leading messages identical to the previous call. */
  sharedMessages: number;
  /** Characters of that shared prefix — the most the cache could have hit. */
  sharedChars: number;
  /** Role + content prefix of the diverging message, before and after. */
  previousPreview?: string;
  currentPreview?: string;
  /** Total characters of this prefix. */
  totalChars: number;
  /** Index of the first message that differs (absent when the prefix extended). */
  firstDiffIndex?: number;
  previousRole?: string;
  currentRole?: string;
  /** The `[system] + first user message` pair changed — the cache anchor moved. */
  anchorChanged: boolean;
  /**
   * True when only the previous request's LAST message differs.
   *
   * That is the designed shape, not a defect: every per-turn block (date,
   * memories, notes, unlocked-tool list) is rendered as one trailing message
   * after the user's turn, and it is never persisted — so the next request
   * replaces it with the assistant's answer and the cacheable prefix still ends
   * at the user message. Reporting this as a change would fire on every turn.
   */
  tailReplaced: boolean;
}

export function computePrefixFingerprint(
  sessionId: string,
  messages: readonly unknown[],
): PrefixFingerprint {
  const hashes: string[] = [];
  const roles: string[] = [];
  const previews: string[] = [];
  const chars: number[] = [];
  for (const message of messages) {
    const serialized = stableMessage(message);
    chars.push(serialized.length);
    hashes.push(createHash('sha1').update(serialized).digest('hex').slice(0, 16));
    const record = message as { role?: unknown; type?: unknown } | null;
    const role = String(record?.role ?? record?.type ?? '?');
    roles.push(role);
    // Previews identify the message that moved, and 200 sessions × 400 messages
    // of 90 chars would be megabytes for a diagnostic. The head region is what
    // a cache anchor is made of; beyond it the index and role are enough.
    if (previews.length < PREVIEW_LIMIT) previews.push(`${role}: ${serialized.slice(0, 90)}`);
  }
  const first = hashes[0] ?? '';
  const second = hashes[1] ?? '';
  return {
    sessionId,
    hashes,
    roles,
    previews,
    chars,
    anchor: createHash('sha1')
      .update(first)
      .update('\u0000')
      .update(second)
      .digest('hex')
      .slice(0, 16),
  };
}

/**
 * Store a call's prefix and diff it against the previous call of the session.
 *
 * A prefix that only EXTENDED (every previous message still identical, new
 * messages appended) is not a change: that is the normal shape of a turn and it
 * keeps every leading message cached. Replacing the previous request's trailing
 * per-turn block is equally normal (`tailReplaced`). Anything else — a rewritten
 * message, a dropped head, an injected block ahead of the tail — is reported
 * with the index and roles, which is what names the culprit.
 */
export function rememberPrefix(current: PrefixFingerprint): PrefixChange | undefined {
  const previous = lastPrefixBySession.get(current.sessionId);
  lastPrefixBySession.delete(current.sessionId);
  lastPrefixBySession.set(current.sessionId, current);
  if (lastPrefixBySession.size > MAX_SESSIONS) {
    const oldest = lastPrefixBySession.keys().next();
    if (!oldest.done) lastPrefixBySession.delete(oldest.value);
  }
  if (!previous) return undefined;

  const limit = Math.min(previous.hashes.length, current.hashes.length);
  let shared = 0;
  while (shared < limit && previous.hashes[shared] === current.hashes[shared]) shared++;

  const change: PrefixChange = {
    sharedMessages: shared,
    sharedChars: current.chars.slice(0, shared).reduce((a, b) => a + b, 0),
    totalChars: current.chars.reduce((a, b) => a + b, 0),
    anchorChanged: previous.anchor !== current.anchor,
    tailReplaced: false,
  };
  if (shared < limit) {
    change.firstDiffIndex = shared;
    change.previousRole = previous.roles[shared];
    change.currentRole = current.roles[shared];
    change.tailReplaced = shared >= previous.hashes.length - 1;
    change.previousPreview = previous.previews[shared];
    change.currentPreview = current.previews[shared];
    if (!change.tailReplaced || change.anchorChanged) {
      prefixDirtyBySession.set(current.sessionId, true);
    }
  } else if (current.hashes.length < previous.hashes.length) {
    // The chain got SHORTER without a diff inside the overlap (trimming).
    change.firstDiffIndex = shared;
    prefixDirtyBySession.set(current.sessionId, true);
  }
  return change;
}

/** Whether the session's prompt prefix was rewritten since the last usage read. */
export function consumePrefixDirty(sessionId: string): boolean {
  const dirty = prefixDirtyBySession.get(sessionId) === true;
  prefixDirtyBySession.delete(sessionId);
  return dirty;
}

export function forgetPrefix(sessionId: string): void {
  lastPrefixBySession.delete(sessionId);
  prefixDirtyBySession.delete(sessionId);
}

// ---------------------------------------------------------------------------
// Agent attachment
// ---------------------------------------------------------------------------

export function attachHeadFingerprint(agent: Agent, fingerprint: HeadFingerprint): void {
  byAgent.set(agent, fingerprint);
}

export function getHeadFingerprint(agent: Agent | undefined): HeadFingerprint | undefined {
  if (!agent) return undefined;
  return byAgent.get(agent);
}
