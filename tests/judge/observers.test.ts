/**
 * Judge observers: the session-scoped tap the chat surface uses to show what
 * the kernel is doing.
 *
 * Two things are load-bearing and tested here:
 *   - a point that answers locally (mode off, breaker open, no key) never
 *     announces a start, so the strip never claims work that did not happen;
 *   - the tap is display-only: no listener means no work, a throwing listener
 *     means no judge failure, and a detached turn stops receiving events.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JudgeEngine } from '../../src/judge/index.js';
import { JudgeLedger } from '../../src/judge/ledger.js';
import {
  attachJudgeObserver,
  judgeObserverCount,
  notifyJudgeEnd,
  notifyJudgeStart,
} from '../../src/judge/observers.js';
import type { JudgeTurnObserver, JudgeVerdictObservation } from '../../src/judge/observers.js';
import { defineDecision, noul, type DecisionSpec } from '../../src/judge/types.js';
import { createMockResolver, mockJudgeConfig, type MockTierSpec } from './mock.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'judge-observer-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeSpec(): DecisionSpec {
  return defineDecision({
    id: 'tool.risk',
    version: 1,
    questions: { q_danger: noul('Is this dangerous?', { true: 'dangerous', false: 'safe' }) },
    policy: () => ({ action: 'ask' }),
    fallback: { action: 'proceed' },
  });
}

function makeEngine(config = mockJudgeConfig({ modes: { default: 'shadow' } })): {
  engine: JudgeEngine;
  tierSpec: MockTierSpec;
} {
  const tierSpec: MockTierSpec = {
    judgeId: 'mock/risk',
    answers: { q_danger: { type: 'noul', probability: 0.9 } },
  };
  const engine = new JudgeEngine({
    config,
    resolver: createMockResolver(tierSpec),
    ledger: new JudgeLedger({ dir: tmpDir }),
  });
  return { engine, tierSpec };
}

/** Collects both halves of the tap into one list, in order. */
function recorder(): {
  events: string[];
  verdicts: JudgeVerdictObservation[];
  observer: JudgeTurnObserver;
} {
  const events: string[] = [];
  const verdicts: JudgeVerdictObservation[] = [];
  return {
    events,
    verdicts,
    observer: {
      onJudgeStart: (info) => events.push(`start:${info.pointId}:${info.mode}`),
      onJudgeEnd: (info) => {
        events.push(`end:${info.pointId}:${info.source}`);
        verdicts.push(info);
      },
    },
  };
}

describe('judge observers — registry', () => {
  it('is session-scoped: a turn only hears its own calls', () => {
    const a = recorder();
    const b = recorder();
    const detachA = attachJudgeObserver('session-a', a.observer);
    const detachB = attachJudgeObserver('session-b', b.observer);

    notifyJudgeStart('session-a', { pointId: 'tool.risk', mode: 'shadow' });

    expect(a.events).toEqual(['start:tool.risk:shadow']);
    expect(b.events).toEqual([]);

    detachA();
    detachB();
    expect(judgeObserverCount()).toBe(0);
  });

  it('survives a listener that throws — display must never become a verdict', () => {
    const detach = attachJudgeObserver('session-a', {
      onJudgeStart: () => {
        throw new Error('surface exploded');
      },
      onJudgeEnd: () => {
        throw new Error('surface exploded');
      },
    });
    // No throw escapes: the engine calls these from inside decide().
    expect(() =>
      notifyJudgeStart('session-a', { pointId: 'tool.risk', mode: 'active' }),
    ).not.toThrow();
    expect(() =>
      notifyJudgeEnd('session-a', {
        pointId: 'tool.risk',
        mode: 'active',
        source: 'judge',
        latencyMs: 5,
        action: 'ask',
      }),
    ).not.toThrow();
    detach();
  });

  it('detaching twice is a no-op, and a detached turn stops receiving', () => {
    const tap = recorder();
    const detach = attachJudgeObserver('session-a', tap.observer);
    detach();
    detach();
    notifyJudgeStart('session-a', { pointId: 'tool.risk', mode: 'shadow' });
    expect(tap.events).toEqual([]);
  });
});

describe('judge observers — engine reporting', () => {
  it('reports a provider round with the measured latency and applied action', async () => {
    const { engine } = makeEngine();
    const tap = recorder();
    const detach = attachJudgeObserver('session-1', tap.observer);

    const verdict = await engine.decide(makeSpec(), {
      state: { command: 'rm -rf /' },
      sessionId: 'session-1',
    });
    detach();

    expect(tap.events).toEqual(['start:tool.risk:shadow', 'end:tool.risk:judge']);
    // Shadow applies the floor but still reports what the model answered.
    expect(verdict.source).toBe('judge');
    expect(tap.verdicts[0]).toMatchObject({
      pointId: 'tool.risk',
      mode: 'shadow',
      source: 'judge',
      action: 'proceed',
      fallbackReason: undefined,
    });
    expect(tap.verdicts[0]!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('stays silent for a point that answers locally (mode off)', async () => {
    const { engine, tierSpec } = makeEngine(mockJudgeConfig({ modes: { default: 'off' } }));
    const calls: unknown[] = [];
    tierSpec.calls = calls as never;
    const tap = recorder();
    attachJudgeObserver('session-1', tap.observer);

    const verdict = await engine.decide(makeSpec(), { state: {}, sessionId: 'session-1' });

    expect(verdict.fallbackReason).toBe('mode-off');
    expect(calls).toHaveLength(0);
    // Nothing was asked, so nothing is announced: a 0 ms local shortcut is not
    // "work the turn waited for".
    expect(tap.events).toEqual([]);
  });

  it('stays silent when there is no provider to ask (no key)', async () => {
    const engine = new JudgeEngine({
      config: mockJudgeConfig({ modes: { default: 'active' } }),
      // Resolver with no tiers == "no key configured for this chain".
      resolver: () => ({
        tiers: [],
        noKeyRefs: ['openrouter/~typesafe/jev-latest'],
        unresolvableRefs: [],
      }),
      ledger: new JudgeLedger({ dir: tmpDir }),
    });
    const tap = recorder();
    attachJudgeObserver('session-1', tap.observer);

    const verdict = await engine.decide(makeSpec(), { state: {}, sessionId: 'session-1' });

    expect(verdict.fallbackReason).toBe('no-key');
    expect(tap.events).toEqual([]);
  });

  it('reports a failed call once, as a fallback', async () => {
    const tap = recorder();
    attachJudgeObserver('session-1', tap.observer);
    const failing = new JudgeEngine({
      config: mockJudgeConfig({ modes: { default: 'active' } }),
      resolver: createMockResolver({
        judgeId: 'mock/risk',
        answers: { q_danger: { type: 'noul', probability: 0.9 } },
        failWith: { stopReason: 'error', errorMessage: 'endpoint down' },
      }),
      ledger: new JudgeLedger({ dir: tmpDir }),
    });

    const verdict = await failing.decide(makeSpec(), { state: {}, sessionId: 'session-1' });

    expect(verdict.source).toBe('fallback');
    // One start, one end — never one end per tier attempt.
    expect(tap.events).toEqual(['start:tool.risk:active', 'end:tool.risk:fallback']);
    expect(tap.verdicts[0]).toMatchObject({ pointId: 'tool.risk', source: 'fallback' });
    expect(tap.verdicts[0]?.fallbackReason).toBeDefined();
  });

  it('reports nothing without a session id — background and IM calls stay anonymous', async () => {
    const { engine } = makeEngine();
    const tap = recorder();
    attachJudgeObserver('session-1', tap.observer);

    await engine.decide(makeSpec(), { state: {} });

    expect(tap.events).toEqual([]);
  });
});
