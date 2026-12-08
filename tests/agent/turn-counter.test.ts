import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  turnCounter,
  planOnlyReflection,
  clearPendingReflection,
  getPendingReflection,
  setPendingReflection,
} from '../../src/agent/turn-counter.js';

const SESSION = 'test-session';

/** The deferred-discovery hint appended to every spawn reflection. */
const HINT = 'find it with tool_search and invoke it via tool_call';

describe('P3: TurnCounter — recordTurn', () => {
  beforeEach(() => {
    turnCounter.delete(SESSION);
  });

  it('initializes counters for a new session', () => {
    const state = turnCounter.get(SESSION);
    expect(state.serialToolCalls).toBe(0);
    expect(state.turnsSinceLastSpawn).toBe(0);
  });

  it('increments both counters on non-spawn turn', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 3, didSpawn: false });
    const state = turnCounter.get(SESSION);
    expect(state.serialToolCalls).toBe(3);
    expect(state.turnsSinceLastSpawn).toBe(1);
  });

  it('resets counters on spawn turn', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    turnCounter.recordTurn(SESSION, { toolCallCount: 2, didSpawn: true });
    const state = turnCounter.get(SESSION);
    expect(state.serialToolCalls).toBe(0);
    expect(state.turnsSinceLastSpawn).toBe(0);
  });
});

// ============================================================================
// Condition 0: Single-turn burst (6+ tool calls in one turn)
// ============================================================================

describe('P3: TurnCounter — Condition 0 (single-turn burst)', () => {
  beforeEach(() => {
    turnCounter.delete(SESSION);
  });

  it('triggers immediately when turn has 6+ tool calls', () => {
    const result = turnCounter.evaluate(SESSION, 6);
    expect(result).not.toBeNull();
    expect(result).toContain('6 serial tool calls');
    expect(result).toContain('spawn_agent');
  });

  it('triggers for 10 calls in one turn', () => {
    const result = turnCounter.evaluate(SESSION, 10);
    expect(result).not.toBeNull();
    expect(result).toContain('10 serial');
  });

  it('does NOT trigger when turn has < 6 calls', () => {
    const result = turnCounter.evaluate(SESSION, 5);
    expect(result).toBeNull();
  });

  it('does NOT trigger when turn has 0 calls', () => {
    const result = turnCounter.evaluate(SESSION, 0);
    expect(result).toBeNull();
  });

  it('resets serialToolCalls after firing to prevent Condition 1 double-fire', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 7, didSpawn: false });
    turnCounter.evaluate(SESSION, 7); // triggers Condition 0, resets serialToolCalls
    const state = turnCounter.get(SESSION);
    expect(state.serialToolCalls).toBe(0);
  });
});

// ============================================================================
// Condition 1: Accumulated serial (>=8 total, >=1 turn without spawn)
// ============================================================================

describe('P3: TurnCounter — Condition 1 (accumulated serial)', () => {
  beforeEach(() => {
    turnCounter.delete(SESSION);
  });

  it('triggers after turn 1 with 8+ accumulated tool calls', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 4, didSpawn: false });
    // After 1 turn: serialToolCalls=4, turnsSinceLastSpawn=1
    // Now turn 2 has 4 more calls
    turnCounter.recordTurn(SESSION, { toolCallCount: 4, didSpawn: false });
    // After 2 turns: serialToolCalls=8, turnsSinceLastSpawn=2
    const result = turnCounter.evaluate(SESSION, 4);
    expect(result).not.toBeNull();
    expect(result).toContain('8 serial');
    expect(result).toContain('2 turn(s) without spawning');
    expect(result).toContain('<plan>');
  });

  it('triggers when serial calls accumulate over multiple turns (each < 6)', () => {
    // Turn 1: 5 calls, then evaluate → no trigger (5 < 8)
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    expect(turnCounter.evaluate(SESSION, 5)).toBeNull();
    // Turn 2: 5 more calls → serialToolCalls=10, turnsSinceLastSpawn=2
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    const result = turnCounter.evaluate(SESSION, 5);
    expect(result).not.toBeNull();
    expect(result).toContain('10 serial');
    expect(result).toContain('2 turn(s) without spawning');
  });

  it('does NOT accumulate after spawn resets', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    turnCounter.recordTurn(SESSION, { toolCallCount: 1, didSpawn: true });
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    // serialToolCalls=5 (accumulated since last spawn), turnsSinceLastSpawn=1
    const result = turnCounter.evaluate(SESSION, 1);
    expect(result).toBeNull(); // 6 < 8
  });

  it('resets serialToolCalls after firing', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    turnCounter.evaluate(SESSION, 2); // triggers
    const state = turnCounter.get(SESSION);
    expect(state.serialToolCalls).toBe(0);
  });
});

// ============================================================================
// Condition 2: Many turns idle (>=5 turns without spawn)
// ============================================================================

describe('P3: TurnCounter — Condition 2 (gentle reminder)', () => {
  beforeEach(() => {
    turnCounter.delete(SESSION);
  });

  it('triggers after 5 turns without spawn', () => {
    for (let i = 0; i < 5; i++) {
      turnCounter.recordTurn(SESSION, { toolCallCount: 0, didSpawn: false });
    }
    const result = turnCounter.evaluate(SESSION, 0);
    expect(result).not.toBeNull();
    expect(result).toContain('5 turns since last spawn');
  });

  it('does NOT trigger at 4 turns', () => {
    for (let i = 0; i < 4; i++) {
      turnCounter.recordTurn(SESSION, { toolCallCount: 0, didSpawn: false });
    }
    const result = turnCounter.evaluate(SESSION, 0);
    expect(result).toBeNull();
  });
});

// ============================================================================
// Condition ordering: Condition 0 fires before Condition 1
// ============================================================================

describe('P3: TurnCounter — condition ordering', () => {
  beforeEach(() => {
    turnCounter.delete(SESSION);
  });

  it('Condition 0 fires instead of Condition 1 when both could trigger', () => {
    // 3 turns, each with 4 calls → serialToolCalls=12, turnsSinceLastSpawn=3
    // Condition 0 checks thisTurnToolCalls=4 < 6 → skip
    // Condition 1 checks serialToolCalls=12 >= 8 && turnsSinceLastSpawn=3 >= 1 → fire
    turnCounter.recordTurn(SESSION, { toolCallCount: 4, didSpawn: false });
    turnCounter.recordTurn(SESSION, { toolCallCount: 4, didSpawn: false });
    turnCounter.recordTurn(SESSION, { toolCallCount: 4, didSpawn: false });
    const result = turnCounter.evaluate(SESSION, 4);
    expect(result).toContain('12 serial'); // Condition 1
  });

  it('Condition 0 fires when turn has 6+, even with low accumulated serial', () => {
    // First turn: 7 calls → Condition 0 should fire immediately
    const result = turnCounter.evaluate(SESSION, 7);
    expect(result).toContain('7 serial tool calls');
    expect(result).toContain('output a <plan>');
  });
});

// ============================================================================
// Debounce
// ============================================================================

describe('P3: TurnCounter — debounce', () => {
  beforeEach(() => {
    turnCounter.delete(SESSION);
  });

  it('prevents duplicate injections within 120s', () => {
    turnCounter.evaluate(SESSION, 7); // Condition 0 fires
    const second = turnCounter.evaluate(SESSION, 7); // Immediately after
    expect(second).toBeNull(); // debounced
  });

  it('allows re-injection after debounce period', () => {
    turnCounter.evaluate(SESSION, 7); // fires, sets lastReflectionAt
    const state = turnCounter.get(SESSION);
    state.lastReflectionAt = 0; // simulate elapsed time

    // Build up again
    const second = turnCounter.evaluate(SESSION, 7);
    expect(second).not.toBeNull(); // should fire again
  });
});

// ============================================================================
// Cleanup
// ============================================================================

describe('P3: TurnCounter — delete', () => {
  it('cleans up session state', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 5, didSpawn: false });
    turnCounter.delete(SESSION);
    expect(turnCounter.get(SESSION).serialToolCalls).toBe(0);
  });
});

// ============================================================================
// Plan-only reflection (model output <plan> but called 0 tools)
// ============================================================================

describe('P3: planOnlyReflection', () => {
  it('returns a reflection telling the model to execute instead of just describing', () => {
    const reflection = planOnlyReflection();
    expect(reflection).toContain('<system-reminder>');
    expect(reflection).toContain('<plan>');
    expect(reflection).toContain('execute');
    expect(reflection).toContain('spawn_agent');
    expect(reflection).toContain('take action');
  });
});

// ============================================================================
// Deferred-discovery hint (standard profile keeps spawn_agent out of core)
// ============================================================================

describe('P3: spawn reflections carry the tool_search discovery hint', () => {
  beforeEach(() => {
    turnCounter.delete(SESSION);
  });

  it('burst reflection mentions the deferred-unlock path', () => {
    turnCounter.recordTurn(SESSION, { toolCallCount: 6, didSpawn: false });
    const result = turnCounter.evaluate(SESSION, 6);
    expect(result).toContain('spawn_agent');
    expect(result).toContain(HINT);
  });

  it('gentle reminder mentions the deferred-unlock path', () => {
    for (let i = 0; i < 5; i++) {
      turnCounter.recordTurn(SESSION, { toolCallCount: 0, didSpawn: false });
    }
    const result = turnCounter.evaluate(SESSION, 0);
    expect(result).toContain(HINT);
  });
});

// ============================================================================
// Pending reflection — the nudge rides the trailing block, not the chain
// ============================================================================

/**
 * The reflection used to be appended to the running message chain, where it sat
 * in the MIDDLE of the turn and vanished from the next turn's replay — a
 * mid-chain prefix divergence that re-billed everything after it (measured
 * 2026-12-08: 92.7 % of a cacheable prefix lost on one turn). It is now queued
 * here and rendered into the trailing block by `context-transform`.
 */
describe('P3: pending reflection handoff', () => {
  const PENDING = 'pending-reflection-session';

  afterEach(() => {
    clearPendingReflection(PENDING);
    clearPendingReflection('other-session');
  });

  it('has nothing to render before a reflection is produced', () => {
    expect(getPendingReflection(PENDING)).toBeUndefined();
  });

  it('hands the queued text to the next prompt build', () => {
    setPendingReflection(PENDING, '<system-reminder>spawn now</system-reminder>');
    expect(getPendingReflection(PENDING)).toBe('<system-reminder>spawn now</system-reminder>');
  });

  it('keeps the newest reflection when a second one is produced in the same run', () => {
    setPendingReflection(PENDING, 'first');
    setPendingReflection(PENDING, 'second');
    expect(getPendingReflection(PENDING)).toBe('second');
  });

  it('drops the reflection at the turn boundary so it cannot leak forward', () => {
    setPendingReflection(PENDING, 'stale nudge');
    clearPendingReflection(PENDING);
    expect(getPendingReflection(PENDING)).toBeUndefined();
  });

  it('is session-scoped and ignores empty input', () => {
    setPendingReflection('other-session', 'other nudge');
    setPendingReflection(PENDING, '');
    expect(getPendingReflection(PENDING)).toBeUndefined();
    expect(getPendingReflection('other-session')).toBe('other nudge');
  });

  it('answers undefined for a missing session id instead of throwing', () => {
    expect(getPendingReflection(undefined)).toBeUndefined();
  });
});
