import { describe, it, expect, beforeEach } from 'vitest';
import {
  getContextStatsSnapshot,
  recordContextTurn,
  forgetContextStats,
  resetContextStats,
} from '../../src/agent/context-stats.js';

describe('context stats', () => {
  beforeEach(() => resetContextStats());

  it('reports the worst pressure and the widest transcript', () => {
    recordContextTurn({
      sessionId: 'a',
      transcriptMessages: 80,
      sentMessages: 80,
      tokens: 4000,
      budgetTokens: 120000,
      trimmed: false,
    });
    recordContextTurn({
      sessionId: 'b',
      transcriptMessages: 210,
      sentMessages: 70,
      tokens: 100000,
      budgetTokens: 120000,
      trimmed: true,
    });
    const snap = getContextStatsSnapshot();
    expect(snap.sessions).toBe(2);
    expect(snap.trimmedSessions).toBe(1);
    expect(snap.maxTranscriptMessages).toBe(210);
    expect(snap.worstPressure?.sessionId).toBe('b');
    expect(snap.worstPressure?.pressure).toBeCloseTo(0.833, 3);
  });

  it('keeps only the latest plan per session', () => {
    recordContextTurn({
      sessionId: 'a',
      transcriptMessages: 10,
      sentMessages: 10,
      tokens: 100,
      budgetTokens: 1000,
      trimmed: false,
    });
    recordContextTurn({
      sessionId: 'a',
      transcriptMessages: 50,
      sentMessages: 20,
      tokens: 900,
      budgetTokens: 1000,
      trimmed: true,
    });
    const snap = getContextStatsSnapshot();
    expect(snap.sessions).toBe(1);
    expect(snap.worstPressure?.transcriptMessages).toBe(50);
  });

  it('forgets an evicted session', () => {
    recordContextTurn({
      sessionId: 'a',
      transcriptMessages: 10,
      sentMessages: 10,
      tokens: 100,
      budgetTokens: 1000,
      trimmed: false,
    });
    forgetContextStats('a');
    expect(getContextStatsSnapshot().sessions).toBe(0);
    expect(getContextStatsSnapshot().worstPressure).toBeUndefined();
  });
});
