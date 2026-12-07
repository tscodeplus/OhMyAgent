import { describe, it, expect } from 'vitest';
import {
  CONTEXT_MESSAGE_GUARDRAIL,
  CONTEXT_TOKEN_BUDGET_CAP,
  CONTEXT_TOKEN_BUDGET_MIN,
  CONTEXT_TRIM_RESERVE_RATIO,
  currentTurnStart,
  planTrim,
  resolveContextBudget,
  startForTokenBudget,
  tokensFrom,
} from '../../src/agent/context-budget.js';
import { createTransformContext } from '../../src/agent/context-transform.js';
import type { AgentMessage } from '../../src/pi-mono/agent/types.js';

/** A message with roughly `chars` characters (the estimator sees the content). */
function msg(role: string, index: number, chars = 400) {
  return {
    role,
    content: `${index}:${'x'.repeat(Math.max(0, chars - String(index).length - 1))}`,
    timestamp: index,
  } as unknown as AgentMessage;
}

function alternating(count: number, chars = 400): AgentMessage[] {
  return Array.from({ length: count }, (_, i) => msg(i % 2 === 0 ? 'user' : 'assistant', i, chars));
}

describe('resolveContextBudget', () => {
  it('caps a huge declared window instead of licensing it', () => {
    // The reported setup: 1M declared window, 32k output reservation.
    const budget = resolveContextBudget({
      contextWindow: 1_000_000,
      maxOutputTokens: 32_000,
      staticContextTokens: 7_000,
    });
    expect(budget.tokens).toBe(CONTEXT_TOKEN_BUDGET_CAP);
    expect(budget.lowWaterTokens).toBeLessThan(budget.tokens);
  });

  it('subtracts the output reservation and the static prefix', () => {
    const budget = resolveContextBudget({
      contextWindow: 60_000,
      maxOutputTokens: 8_000,
      staticContextTokens: 7_000,
    });
    expect(budget.tokens).toBe(45_000);
  });

  it('never exceeds a small window, even below the floor', () => {
    const budget = resolveContextBudget({ contextWindow: 5_000, maxOutputTokens: 1_000 });
    expect(budget.tokens).toBe(4_000);
    expect(budget.tokens).toBeLessThanOrEqual(5_000);
  });

  it('falls back to the cap when the window is unknown', () => {
    expect(resolveContextBudget({}).tokens).toBe(CONTEXT_TOKEN_BUDGET_CAP);
    expect(resolveContextBudget({ contextWindow: 0 }).tokens).toBe(CONTEXT_TOKEN_BUDGET_CAP);
  });

  it('calibration restates the budget in honest-estimate space (review #P13)', () => {
    // factor 1.2 = actual tokens run 20% over the estimate: the same real
    // conversation is bigger than the budget believes, so the estimated-space
    // budget shrinks by the factor.
    const nominal = resolveContextBudget({
      contextWindow: 60_000,
      maxOutputTokens: 8_000,
      staticContextTokens: 7_000,
    });
    const calibrated = resolveContextBudget({
      contextWindow: 60_000,
      maxOutputTokens: 8_000,
      staticContextTokens: 7_000,
      calibrationFactor: 1.2,
    });
    expect(calibrated.tokens).toBe(Math.round(45_000 / 1.2));
    expect(calibrated.lowWaterTokens).toBe(
      Math.round(calibrated.tokens * (1 - CONTEXT_TRIM_RESERVE_RATIO)),
    );
    expect(nominal.tokens).toBe(45_000);

    // factor < 1 (actual runs under the estimate) grows the budget back
    // toward the window ceiling but never past it.
    const grown = resolveContextBudget({
      contextWindow: 60_000,
      maxOutputTokens: 8_000,
      staticContextTokens: 7_000,
      calibrationFactor: 0.8,
    });
    expect(grown.tokens).toBe(Math.min(45_000, Math.round(45_000 / 0.8)));
  });

  it('calibration cannot push a capped budget past the cap (review #P13)', () => {
    const calibrated = resolveContextBudget({
      contextWindow: 1_000_000,
      maxOutputTokens: 32_000,
      calibrationFactor: 0.7,
    });
    expect(calibrated.tokens).toBe(CONTEXT_TOKEN_BUDGET_CAP);
  });

  it('honours a keepRecentTokens override, clamped by the ceiling', () => {
    expect(resolveContextBudget({ contextWindow: 200_000, keepRecentTokens: 40_000 }).tokens).toBe(
      40_000,
    );
    expect(resolveContextBudget({ contextWindow: 200_000, keepRecentTokens: 900_000 }).tokens).toBe(
      CONTEXT_TOKEN_BUDGET_CAP,
    );
    // never more than the window allows
    expect(resolveContextBudget({ contextWindow: 30_000, keepRecentTokens: 25_000 }).tokens).toBe(
      25_000,
    );
  });

  it('keeps the floor usable but not above the window', () => {
    const tiny = resolveContextBudget({ contextWindow: 6_000 });
    expect(tiny.tokens).toBe(CONTEXT_TOKEN_BUDGET_MIN - 0 > 6_000 ? 6_000 : tiny.tokens);
    expect(tiny.tokens).toBeGreaterThan(0);
  });
});

describe('startForTokenBudget / tokensFrom', () => {
  it('walks back until the budget is spent', () => {
    const messages = alternating(50); // ~100 tokens each
    const total = tokensFrom(messages, 0);
    const start = startForTokenBudget(messages, Math.floor(total / 2));
    expect(start).toBeGreaterThan(0);
    expect(tokensFrom(messages, start)).toBeLessThanOrEqual(Math.floor(total / 2));
  });

  it('keeps everything when the budget is ample', () => {
    expect(startForTokenBudget(alternating(10), 1_000_000)).toBe(0);
  });
});

describe('planTrim', () => {
  const budget = { tokens: 5_000, lowWaterTokens: 3_500 };

  it('does not trim while the transcript fits', () => {
    const plan = planTrim({ messages: alternating(10), budget });
    expect(plan.start).toBe(0);
    expect(plan.repinned).toBe(false);
    expect(plan.keptTokens).toBeLessThanOrEqual(budget.tokens);
  });

  it('pins to the low-water mark on the first over-budget call', () => {
    const messages = alternating(200); // ~20k tokens
    const plan = planTrim({ messages, budget });
    expect(plan.start).toBeGreaterThan(0);
    expect(plan.keptTokens).toBeLessThanOrEqual(budget.lowWaterTokens);
    // the first commit is not a "re-pin" (there was no boundary before)
    expect(plan.repinned).toBe(false);
  });

  it('keeps the pinned boundary while the window still fits', () => {
    const first = planTrim({ messages: alternating(200), budget });
    const grown = planTrim({
      messages: alternating(206),
      budget,
      pinnedStart: first.start,
    });
    expect(grown.start).toBe(first.start);
    expect(grown.repinned).toBe(false);
  });

  it('re-pins only when the pinned window runs out of room', () => {
    const first = planTrim({ messages: alternating(200), budget });
    const muchLater = planTrim({
      messages: alternating(400),
      budget,
      pinnedStart: first.start,
    });
    expect(muchLater.repinned).toBe(true);
    expect(muchLater.start).toBeGreaterThan(first.start);
    expect(muchLater.keptTokens).toBeLessThanOrEqual(budget.lowWaterTokens);
  });

  it('never cuts into the turn being answered', () => {
    const messages = alternating(200);
    const turnStart = 190;
    const plan = planTrim({ messages, budget, currentTurnStart: turnStart });
    // the whole turn survives; anything older that still fits may come along
    expect(plan.start).toBeLessThanOrEqual(turnStart);
    expect(plan.cutIntoCurrentTurn).toBe(false);
  });

  it('cuts into the turn when the turn alone exceeds the budget', () => {
    const messages = alternating(200);
    const turnStart = 100; // the turn is ~10k tokens, twice the budget
    const plan = planTrim({ messages, budget, currentTurnStart: turnStart });
    expect(plan.cutIntoCurrentTurn).toBe(true);
    expect(plan.start).toBeGreaterThan(turnStart);
  });

  it('applies the entry guardrail as a ceiling', () => {
    const messages = alternating(600, 10); // tiny messages, well inside the budget
    const plan = planTrim({ messages, budget, maxMessages: 100 });
    expect(plan.start).toBe(500);
    expect(messages.length - plan.start).toBe(100);
  });

  it('leaves the guardrail constant far above the old count cap', () => {
    expect(CONTEXT_MESSAGE_GUARDRAIL).toBeGreaterThan(100);
  });

  describe('guardrail-vs-budget observability (P9)', () => {
    it('flags when the guardrail forces the start past the token budget', () => {
      // ~2k tokens total, far inside the 5k budget: the token budget would
      // keep everything (start 0), but the entry guardrail forces start 500.
      const messages = alternating(600, 10);
      const plan = planTrim({ messages, budget, maxMessages: 100 });
      expect(plan.budgetStart).toBe(0);
      expect(plan.start).toBe(500);
      expect(plan.guardrailForced).toBe(true);
    });

    it('does not flag a token-budget trim the guardrail did not cause', () => {
      const messages = alternating(200); // ~20k tokens, over the budget
      const plan = planTrim({ messages, budget });
      expect(plan.start).toBeGreaterThan(0);
      expect(plan.guardrailForced).toBe(false);
      expect(plan.start).toBe(plan.budgetStart);
    });

    it('reports the pinned boundary as the budget start while it fits', () => {
      const first = planTrim({ messages: alternating(200), budget });
      const grown = planTrim({
        messages: alternating(206),
        budget,
        pinnedStart: first.start,
      });
      expect(grown.budgetStart).toBe(first.start);
      expect(grown.guardrailForced).toBe(false);
    });

    it('surfaces the forced clamp through the transform log', async () => {
      const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn() };
      const transform = createTransformContext({ maxMessages: 5, sessionKey: 'p9-obs', logger });
      // 20 small messages: everything fits the (default, large) token budget,
      // so start 15 is purely the guardrail's doing.
      await transform(alternating(20, 10));
      expect(logger.debug).toHaveBeenCalledWith(
        expect.objectContaining({ budgetStart: 0, forcedStart: 15 }),
        'entry-count guardrail forced the trim past the token budget',
      );
    });
  });
});

describe('currentTurnStart', () => {
  it('ignores the injected per-turn block', () => {
    const messages = [
      msg('user', 0),
      msg('assistant', 1),
      msg('user', 2),
      msg('assistant', 3),
      { ...msg('user', 4), injected: true } as unknown as AgentMessage,
    ];
    expect(currentTurnStart(messages)).toBe(2);
  });

  it('returns -1 when no user message exists', () => {
    expect(currentTurnStart([msg('assistant', 0)])).toBe(-1);
  });
});

describe('transform window (cache anchor)', () => {
  /** Small window so the token budget is reachable with tiny fixtures. */
  const makeTransform = () =>
    createTransformContext({ sessionKey: 'anchor-test', modelWindow: { contextWindow: 4_000 } });

  it('holds the first sent message across a turn’s growth (cache anchor)', async () => {
    // The live defect: every tool cycle re-pinned, so the provider's cache
    // anchor moved on every call and the prompt was re-billed 30+ times in one
    // turn. Now the reserve absorbs the growth: the head must be identical
    // until the reserve runs out, then advance ONCE (not per call).
    const transform = makeTransform();
    const firsts: string[] = [];
    for (const count of [120, 124, 128, 132, 136, 140]) {
      const out = await transform(alternating(count));
      firsts.push(String((out[0] as { content: string }).content).slice(0, 6));
    }
    // ~400 tokens of growth per step against a 1200-token reserve: at most one
    // advance in six calls, where the sliding window produced six.
    expect(new Set(firsts).size).toBeLessThanOrEqual(2);
    expect(firsts.slice(0, 3)).toEqual([firsts[0], firsts[0], firsts[0]]);
  });

  it('never sends more than the budget allows', async () => {
    const transform = makeTransform();
    const out = await transform(alternating(400));
    const tokens = tokensFrom(out as unknown as AgentMessage[], 0);
    // 4000-token window, no output reserve configured here
    expect(tokens).toBeLessThanOrEqual(4_000 + 200);
    expect(out.length).toBeLessThan(400);
  });
});

describe('prefix dirty flag wiring', () => {
  it('keys the flag the same way the usage verdict reads it', async () => {
    // Regression: the transform once stored the flag under the agent-namespaced
    // injection scope while `event-bridge` consumed it under the plain session
    // id, so a real prefix rewrite was reported as a provider miss.
    const { consumePrefixDirty, forgetHead } = await import('../../src/agent/cache-head.js');
    forgetHead('wiring-test');
    const transform = createTransformContext({
      sessionKey: 'wiring-test',
      modelWindow: { contextWindow: 4_000 },
    });
    await transform(alternating(120));
    await transform(alternating(124));
    // A shrink is always a change (nothing matched the tail boundary).
    await transform(alternating(60).map((m, i) => ({ ...m, content: `rewritten-${i}` })));
    expect(consumePrefixDirty('wiring-test')).toBe(true);
    forgetHead('wiring-test');
  });
});
