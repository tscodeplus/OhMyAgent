/**
 * Context budget — how much conversation a request may carry.
 *
 * The transcript trim used to be bounded by a MESSAGE COUNT (`MAX_CONTEXT_MESSAGES`
 * = 100 entries). That number was written when a turn was two entries (user,
 * assistant), so 100 meant "about fifty turns". Tool use broke the equivalence:
 * one turn now contributes 1 user + one assistant message per model response +
 * ONE TOOL RESULT PER TOOL CALL, so a single 41-tool turn adds ~78 entries. The
 * count cap then fires mid-turn on a prompt that is nowhere near the model's
 * window — measured live: a 100-entry transcript at ~55k tokens against a
 * declared 1M window — and every trim from the head moves the provider's cache
 * anchor (`[system] + first message`), re-billing the whole prompt.
 *
 * So the bound is TOKENS, which is what the provider charges and limits, with
 * the message count kept only as a structural guardrail (a request with
 * thousands of tiny entries is not something a provider handles well either).
 *
 * Everything here is pure so the planning is testable without an agent.
 */

import type { AgentMessage } from '../pi-mono/agent/types.js';
import { estimateMessageTokensCached } from './compress.js';

/**
 * Hard ceiling on conversation tokens, independent of the declared window.
 *
 * A 1M-token window does not mean 1M tokens per turn is a good idea: the first
 * turn that carries that much is billed at full price even on a cold cache, and
 * latency follows. 120k keeps a long agent session honest while leaving the
 * cache-friendly "grow, never trim" path intact for real conversations (the
 * measured incident was ~55k).
 */
export const CONTEXT_TOKEN_BUDGET_CAP = 120_000;

/** Floor: below this a conversation has no room to remember anything. */
export const CONTEXT_TOKEN_BUDGET_MIN = 8_000;

/**
 * Structural guardrail on entries per request. Deliberately far above the old
 * 100: it exists to stop pathological transcripts, not to schedule trims.
 */
export const CONTEXT_MESSAGE_GUARDRAIL = 400;

/**
 * How much of the budget a re-pin gives back (low-water mark).
 *
 * Trimming exactly to the budget would leave the window full, so the next
 * appended message forces another trim — and each trim moves the cache anchor.
 * Dropping to `budget * (1 - reserve)` buys that many tokens of growth before
 * the next re-pin, i.e. several tool cycles of warm cache.
 */
export const CONTEXT_TRIM_RESERVE_RATIO = 0.3;

export interface ContextBudget {
  /** Conversation tokens (messages only; the static prefix is separate). */
  tokens: number;
  /** Where a re-pin lands, leaving room to grow before the next one. */
  lowWaterTokens: number;
}

export interface ContextBudgetInput {
  /** Model window as configured; unknown falls back to the cap. */
  contextWindow?: number;
  /** Output reservation (`max_tokens`): never spend the window on input alone. */
  maxOutputTokens?: number;
  /** System prompt + tool declarations, which the budget must not count twice. */
  staticContextTokens?: number;
  /** Explicit override (compress.keepRecentTokens) — still clamped to the cap. */
  keepRecentTokens?: number;
  /**
   * Token-estimate calibration (review #P13): the per-session EMA of actual
   * provider tokens over estimated tokens (token-calibration.ts). The budget
   * is stated in ESTIMATED tokens, so a factor of 1.2 (actual runs 20% over
   * the estimate) means the estimate lies: the same real conversation is
   * 20% bigger than the budget believes. Dividing the requested budget by the
   * factor restates it in honest-estimate space — the trim and the
   * compression trigger both derive from this single number, so calibration
   * is applied EXACTLY ONCE here. Never multiply it into a threshold again.
   *
   * The factor is read once per runtime and frozen for its lifetime: a moving
   * budget would re-pin the cache anchor on every drift step (one full
   * re-bill each). Runtime rebuilds re-read the learned factor; a fresh
   * session starts at 1 (no samples yet).
   */
  calibrationFactor?: number;
}

/**
 * Resolve the conversation budget for one request.
 *
 * `window - outputReserve - staticPrefix` is what can be spent on history;
 * clamped into [MIN, CAP] so an undeclared window (0/undefined) still yields a
 * usable number and a 1M window does not license 1M-token turns.
 */
export function resolveContextBudget(input: ContextBudgetInput = {}): ContextBudget {
  const window = input.contextWindow && input.contextWindow > 0 ? input.contextWindow : undefined;
  const output = input.maxOutputTokens && input.maxOutputTokens > 0 ? input.maxOutputTokens : 0;
  const staticTokens = Math.max(0, input.staticContextTokens ?? 0);
  const usable = window === undefined ? CONTEXT_TOKEN_BUDGET_CAP : window - output - staticTokens;
  const requestedBase =
    input.keepRecentTokens && input.keepRecentTokens > 0 ? input.keepRecentTokens : usable;
  // Calibrate before the clamp so the cap still bounds a factor < 1: a
  // 120k cap with factor 0.7 must not license 171k estimated tokens.
  const factor =
    input.calibrationFactor &&
    Number.isFinite(input.calibrationFactor) &&
    input.calibrationFactor > 0
      ? input.calibrationFactor
      : 1;
  const requested = requestedBase / factor;
  // The ceiling is the window (never the cap alone) — a small model must not be
  // handed a budget larger than its own context — and the floor only applies
  // while it still fits under that ceiling.
  const ceiling = Math.max(1, Math.min(CONTEXT_TOKEN_BUDGET_CAP, usable));
  const tokens = Math.round(
    Math.max(Math.min(ceiling, CONTEXT_TOKEN_BUDGET_MIN), Math.min(requested, ceiling)),
  );
  return { tokens, lowWaterTokens: Math.round(tokens * (1 - CONTEXT_TRIM_RESERVE_RATIO)) };
}

/**
 * Index of the first message to keep so that the messages from there on fit
 * `budgetTokens`. Walks backwards; `messages.length` when nothing fits.
 */
export function startForTokenBudget(
  messages: readonly AgentMessage[],
  budgetTokens: number,
): number {
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const cost = estimateMessageTokensCached(messages[i] as AgentMessage);
    if (used + cost > budgetTokens) return i + 1;
    used += cost;
  }
  return 0;
}

/** Sum of the estimated tokens from `from` to the end. */
export function tokensFrom(messages: readonly AgentMessage[], from: number): number {
  let used = 0;
  for (let i = Math.max(0, from); i < messages.length; i++) {
    used += estimateMessageTokensCached(messages[i] as AgentMessage);
  }
  return used;
}

export interface TrimPlan {
  /** Index into the non-system messages of the first one to send. */
  start: number;
  /** The boundary moved on this call (a re-bill is expected once). */
  repinned: boolean;
  /** The trim had to cut into the current turn: the turn alone exceeds the budget. */
  cutIntoCurrentTurn: boolean;
  /** Tokens of the messages kept. */
  keptTokens: number;
  /** Budget the plan was made against. */
  budgetTokens: number;
  /**
   * Where the TOKEN BUDGET would start the window (the pin when it still fits,
   * else the low-water walk), before the structural guardrail clamped it.
   */
  budgetStart: number;
  /**
   * True when the entry-count guardrail pushed `start` past `budgetStart`
   * (review P9): the window then covers more tokens than the budget allows, so
   * the next round finds the pin invalid and re-pins — one extra re-bill per
   * guardrail event. Observability first; if real traffic shows this often,
   * the reviewed remedy is a `max(budgetStart, count - max)` compromise.
   */
  guardrailForced: boolean;
}

export interface TrimPlanInput {
  /** Non-system transcript, oldest first. */
  messages: readonly AgentMessage[];
  budget: ContextBudget;
  /** Previous pinned start, or -1. */
  pinnedStart?: number;
  /** Index of the first message of the current turn (never dropped when it fits). */
  currentTurnStart?: number;
  /** Structural guardrail: never send more than this many entries. */
  maxMessages?: number;
}

/**
 * Decide where the window starts.
 *
 * Three bounds, in priority order: the token budget (what providers charge),
 * the structural guardrail, and the "never drop the turn being answered" floor.
 * A single pin is reused across calls and only re-pinned when the window no
 * longer fits, so the cache anchor holds for a whole turn instead of sliding
 * on every tool cycle.
 */
export function planTrim(input: TrimPlanInput): TrimPlan {
  const messages = input.messages;
  const count = messages.length;
  const budgetTokens = input.budget.tokens;
  const maxMessages = input.maxMessages ?? CONTEXT_MESSAGE_GUARDRAIL;
  if (count === 0) {
    return {
      start: 0,
      repinned: false,
      cutIntoCurrentTurn: false,
      keptTokens: 0,
      budgetTokens,
      budgetStart: 0,
      guardrailForced: false,
    };
  }

  const previous = input.pinnedStart ?? -1;
  // "Does the banked window still fit?" is a question about the tokens it
  // covers, not about where the budget would start today: a pinned boundary is
  // valid as long as the messages after it stay inside the budget, even when a
  // fresh plan would have picked a later one.
  const pinFits =
    previous >= 0 && previous <= count - 1 && tokensFrom(messages, previous) <= budgetTokens;
  // The token-budget boundary, computed BEFORE the guardrail clamp so the
  // clamp's effect stays observable (review P9).
  const budgetStart = pinFits
    ? previous
    : startForTokenBudget(messages, input.budget.lowWaterTokens);
  let start: number = budgetStart;
  let repinned = previous >= 0 && start !== previous;
  // Never trim more than the guardrail allows to be sent.
  start = Math.max(start, count - maxMessages);
  start = Math.min(start, count - 1);

  // Keep the turn that is being answered: its tool results are the working set.
  // When the turn alone exceeds the budget there is nothing to protect, so the
  // trim proceeds inside it.
  const turnStart = input.currentTurnStart ?? -1;
  let cutIntoCurrentTurn = false;
  if (turnStart > 0 && start > turnStart) {
    if (tokensFrom(messages, turnStart) <= budgetTokens) {
      // Keeping the whole turn means nothing was dropped from the live prefix,
      // so this call is not a re-bill even when the boundary is older than the pin.
      start = turnStart;
      repinned = false;
    } else {
      cutIntoCurrentTurn = true;
    }
  }

  // Guardrail-forced: the structural clamp ended up AFTER the token-budget
  // boundary (the turn-start protection above can only pull `start` back, so
  // comparing the final value is the honest reading).
  const guardrailForced = start > budgetStart;

  return {
    start,
    repinned,
    cutIntoCurrentTurn,
    keptTokens: tokensFrom(messages, start),
    budgetTokens,
    budgetStart,
    guardrailForced,
  };
}

/**
 * Index of the first message of the turn currently being answered: the last
 * user message that was NOT injected by the transform (the per-turn context
 * block is a user-role message appended after the real turn).
 */
export function currentTurnStart(messages: readonly AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; injected?: boolean } | null;
    if (message?.role === 'user' && message.injected !== true) return i;
  }
  return -1;
}
