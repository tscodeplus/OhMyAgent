/**
 * Token-estimate calibration (review P13): pairing, EMA, clamps, unpaired
 * skip, and the minimum-sample floor.
 *
 * The factor is consumed ONLY by the compression trigger; the trim budget
 * stays on the nominal estimate (the pin exists precisely so a moving average
 * cannot move the cache anchor).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  calibrationFactor,
  getCalibrationState,
  recordActualPromptTokens,
  recordContextEstimate,
  resetTokenCalibration,
} from '../../src/agent/token-calibration.js';

const SESSION = 'calibration-test-session';

beforeEach(() => {
  resetTokenCalibration();
});

describe('token calibration', () => {
  it('publishes no factor until the minimum sample count has paired', () => {
    // 3 paired samples below the floor of 4: the estimate is trusted as-is.
    for (let i = 0; i < 3; i++) {
      recordContextEstimate(SESSION, 100);
      recordActualPromptTokens(SESSION, 150); // ratio 1.5
    }
    expect(getCalibrationState(SESSION)).toMatchObject({ samples: 3, factor: 1 });
    expect(calibrationFactor(SESSION)).toBe(1);

    // The 4th pairing publishes the EMA factor.
    recordContextEstimate(SESSION, 100);
    recordActualPromptTokens(SESSION, 150);
    expect(calibrationFactor(SESSION)).toBe(1.5);
    expect(getCalibrationState(SESSION)).toMatchObject({ samples: 4, pending: false });
  });

  it('pairs estimate → usage by recency, one estimate per usage', () => {
    recordContextEstimate(SESSION, 100);
    recordContextEstimate(SESSION, 200); // the later estimate replaces the pending one
    recordActualPromptTokens(SESSION, 200); // ratio 1.0 against the LAST estimate
    expect(getCalibrationState(SESSION)).toMatchObject({ samples: 1, pending: false });
  });

  it('skips an unpaired usage instead of guessing which estimate it belongs to', () => {
    recordActualPromptTokens(SESSION, 500);
    expect(getCalibrationState(SESSION)).toMatchObject({ samples: 0, factor: 1 });
    expect(calibrationFactor(SESSION)).toBe(1);
  });

  it('computes the EMA with weight 0.2 over paired ratios', () => {
    // Ratios [1.2, 0.8, 1.0, 1.0]; the stored factor is clamped to [0.7, 1.5]
    // at every step (none of these cross it).
    //   seed 1.2 → 1.2*0.8 + 0.8*0.2 = 1.12 → 1.12*0.8 + 1.0*0.2 = 1.096
    //          → 1.096*0.8 + 1.0*0.2 = 1.0768
    const ratios = [120, 80, 100, 100];
    for (const actual of ratios) {
      recordContextEstimate(SESSION, 100);
      recordActualPromptTokens(SESSION, actual);
    }
    expect(calibrationFactor(SESSION)).toBeCloseTo(1.0768, 5);
    expect(getCalibrationState(SESSION)).toMatchObject({ samples: 4 });
  });

  it('clamps samples outside the pairing-artifact ratio range (0.5..2.0)', () => {
    // Ratio 5.0 (> 2.0) is an artifact — it must not move the factor at all.
    recordContextEstimate(SESSION, 100);
    recordActualPromptTokens(SESSION, 500);
    expect(getCalibrationState(SESSION)).toMatchObject({ samples: 0, pending: false });

    // Ratio 0.25 (< 0.5) — same.
    recordContextEstimate(SESSION, 100);
    recordActualPromptTokens(SESSION, 25);
    expect(getCalibrationState(SESSION)).toMatchObject({ samples: 0, pending: false });

    // Boundary values count.
    recordContextEstimate(SESSION, 100);
    recordActualPromptTokens(SESSION, 50); // ratio 0.5
    recordContextEstimate(SESSION, 100);
    recordActualPromptTokens(SESSION, 200); // ratio 2.0
    recordContextEstimate(SESSION, 100);
    recordActualPromptTokens(SESSION, 100); // ratio 1.0
    recordContextEstimate(SESSION, 100);
    recordActualPromptTokens(SESSION, 100); // ratio 1.0
    // EMA over [0.5, 2.0, 1.0, 1.0], with the STORED factor clamped to
    // [0.7, 1.5] at every step: 0.5→0.7; 0.7*0.8+2*0.2=0.96; 0.96*0.8+0.2=0.968;
    // 0.968*0.8+0.2=0.9744.
    expect(calibrationFactor(SESSION)).toBeCloseTo(0.9744, 5);
  });

  it('clamps the published factor into [0.7, 1.5]', () => {
    // Ratios 0.5 forever drive the EMA toward 0.5, below the publish floor.
    for (let i = 0; i < 6; i++) {
      recordContextEstimate(SESSION, 100);
      recordActualPromptTokens(SESSION, 50); // ratio 0.5
    }
    expect(calibrationFactor(SESSION)).toBe(0.7);

    resetTokenCalibration();

    for (let i = 0; i < 6; i++) {
      recordContextEstimate(SESSION, 100);
      recordActualPromptTokens(SESSION, 200); // ratio 2.0
    }
    expect(calibrationFactor(SESSION)).toBe(1.5);
  });

  it('ignores degenerate inputs (no session, non-positive tokens)', () => {
    expect(() => recordContextEstimate('', 100)).not.toThrow();
    expect(() => recordContextEstimate(SESSION, 0)).not.toThrow();
    expect(() => recordActualPromptTokens('', 100)).not.toThrow();
    expect(() => recordActualPromptTokens(SESSION, 0)).not.toThrow();
    expect(getCalibrationState('')).toMatchObject({ factor: 1, samples: 0, pending: false });
    expect(getCalibrationState(SESSION)).toMatchObject({ pending: false });
  });

  it('tracks the pending estimate between record and usage', () => {
    expect(getCalibrationState(SESSION).pending).toBe(false);
    recordContextEstimate(SESSION, 100);
    expect(getCalibrationState(SESSION).pending).toBe(true);
    recordActualPromptTokens(SESSION, 100);
    expect(getCalibrationState(SESSION).pending).toBe(false);
  });
});
