/**
 * Per-point gray bands (`judge.points.<id>.grayBand`).
 *
 * The gray band is the calibrated uncertainty window: an answer inside it is
 * discarded (fail-closed to `spec.fallback`) and treated as "the judge did not
 * decide". It used to be one global pair for every point; measurements differ
 * per point, so the pair is overridable per point with the global pair as the
 * default. These tests pin that a band actually changes the decision for a
 * fixed verdict, and that the numbers stay validated.
 */

import { describe, expect, it } from 'vitest';
import { judgeSectionSchema } from '../../src/app/config.js';
import { JudgeEngine } from '../../src/judge/engine.js';
import { isGrayAnswer, validateAnswers } from '../../src/judge/protocol-map.js';
import {
  DEFAULT_GRAY_BAND,
  defineDecision,
  noul,
  choice,
  type DecisionSpec,
} from '../../src/judge/types.js';
import { createMockResolver, mockJudgeConfig } from './mock.js';

/** Fixed verdict: one noul answered at 0.9 (confidently "yes"). */
const CONFIDENT_YES = 0.9;

function admissionSpec(): DecisionSpec {
  return defineDecision({
    id: 'tool.admission',
    version: 1,
    questions: { c1: noul('Keep this chunk?', { true: 'useful', false: 'noise' }) },
    policy: () => ({ action: 'keep', ids: ['c1'] }),
    fallback: { action: 'keep-all' },
  });
}

function engineWith(points: Record<string, { grayBand?: readonly [number, number] }>) {
  return new JudgeEngine({
    config: mockJudgeConfig({
      modes: { default: 'active' },
      points: points as never,
    }),
    resolver: createMockResolver({
      judgeId: 'mock/j1',
      answers: { c1: { type: 'noul', probability: CONFIDENT_YES } },
    }),
  });
}

describe('judge.points.<id>.grayBand', () => {
  it('a wide band turns the same confident answer into a gray fallback', async () => {
    // Default band (0.25..0.75): 0.9 is outside it → judged, policy applied.
    const judged = await engineWith({}).decide(admissionSpec(), { state: { chunks: 1 } });
    expect(judged.source).toBe('judge');
    expect(judged.outcome).toEqual({ action: 'keep', ids: ['c1'] });

    // Same verdict, band widened to 0.05..0.95 → 0.9 is now uncertain → the
    // answer is discarded and the pre-judge floor stands.
    const gray = await engineWith({ 'tool.admission': { grayBand: [0.05, 0.95] } }).decide(
      admissionSpec(),
      { state: { chunks: 1 } },
    );
    expect(gray.source).toBe('fallback');
    expect(gray.fallbackReason).toBe('gray-zone');
    expect(gray.outcome).toEqual({ action: 'keep-all' });
  });

  it('a per-point band only affects its own point', async () => {
    const engine = engineWith({ 'memory.capture': { grayBand: [0.05, 0.95] } });
    const admission = await engine.decide(admissionSpec(), { state: { chunks: 1 } });
    expect(admission.source).toBe('judge');

    const capture = await engine.decide(
      defineDecision({
        id: 'memory.capture',
        version: 1,
        questions: { c1: noul('Correction?', { true: 'yes', false: 'no' }) },
        policy: () => ({ action: 'discard' }),
        fallback: { action: 'none' },
      }),
      { state: { messages: 1 } },
    );
    expect(capture.source).toBe('fallback');
    expect(capture.fallbackReason).toBe('gray-zone');
  });

  it('keeps the historical default when nothing is configured', async () => {
    expect(DEFAULT_GRAY_BAND).toEqual([0.25, 0.75]);
    const question = noul('Keep?');
    expect(isGrayAnswer(question, { type: 'noul', probability: 0.5 })).toBe(true);
    expect(isGrayAnswer(question, { type: 'noul', probability: 0.9 })).toBe(false);
    // choice/score compare confidence against the band midpoint (0.5 by default)
    const pick = choice('Which?', { a: null, b: null });
    expect(
      isGrayAnswer(pick, { type: 'choice', choice: 'a', probabilities: {}, confidence: 0.4 }),
    ).toBe(true);
    // …so a narrower band also tightens the confidence threshold for this point.
    expect(
      isGrayAnswer(
        pick,
        { type: 'choice', choice: 'a', probabilities: {}, confidence: 0.4 },
        [0.2, 0.4],
      ),
    ).toBe(false);
  });

  it('validateAnswers applies the band it is given', () => {
    const questions = { c1: noul('Keep?') };
    const answers = { c1: { type: 'bool', probability: 0.9 } } as never;
    expect(validateAnswers(questions, answers).anyGray).toBe(false);
    const wide = validateAnswers(questions, answers, [0.05, 0.95]);
    expect(wide.anyGray).toBe(true);
    expect(wide.grayKeys).toEqual(['c1']);
  });
});

describe('judge.points validation', () => {
  it('accepts a measured band and defaults the rest', () => {
    const parsed = judgeSectionSchema.parse({
      points: { 'tool.admission': { grayBand: [0.35, 0.65] } },
      autopilot: { enabled: true },
    });
    expect(parsed.points).toEqual({ 'tool.admission': { grayBand: [0.35, 0.65] } });
    expect(parsed.autopilot).toEqual({ enabled: true });

    const empty = judgeSectionSchema.parse({});
    expect(empty.points).toEqual({});
    // Promotion is never automatic: the audit flag defaults off.
    expect(empty.autopilot).toEqual({ enabled: false });
    // …and so does every point mode without an explicit entry.
    expect(empty.modes).toEqual({});
  });

  it('rejects an inverted or out-of-range band', () => {
    expect(judgeSectionSchema.safeParse({ points: { x: { grayBand: [0.9, 0.1] } } }).success).toBe(
      false,
    );
    expect(judgeSectionSchema.safeParse({ points: { x: { grayBand: [1.5, 2] } } }).success).toBe(
      false,
    );
    expect(judgeSectionSchema.safeParse({ points: { x: { grayBand: [0.3] } } }).success).toBe(
      false,
    );
  });
});
