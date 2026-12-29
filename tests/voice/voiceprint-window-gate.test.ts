import { describe, expect, it } from 'vitest';
import {
  assembleKeepPcm16le,
  planSpanWindows,
  planSpanWindowsWithGaps,
  planUtteranceWindows,
  type VoiceprintGateWindow,
} from '../../src/voice/voiceprint/window-gate.js';
import { mergeDiarizeSpans, type DiarizeSegment } from '../../src/voice/voiceprint/diarize.js';

const SR = 16000;

describe('planUtteranceWindows', () => {
  it('returns one whole-utterance window when windowMs is 0 or audio fits', () => {
    expect(planUtteranceWindows(SR, 0, 0)).toEqual([{ startSample: 0, endSample: SR }]);
    expect(planUtteranceWindows(1000, SR, 1)).toEqual([{ startSample: 0, endSample: 1000 }]);
  });

  it('splits 4 s of audio into 1 s windows', () => {
    expect(planUtteranceWindows(4 * SR, SR, 0)).toEqual([
      { startSample: 0, endSample: SR },
      { startSample: SR, endSample: 2 * SR },
      { startSample: 2 * SR, endSample: 3 * SR },
      { startSample: 3 * SR, endSample: 4 * SR },
    ]);
  });

  it('absorbs a sub-minimum remainder into the previous window', () => {
    // 4.3 s with a 0.5 s minimum remainder: the 0.3 s stub merges into the
    // fourth window (which then verifies 1.3 s).
    expect(planUtteranceWindows(Math.round(4.3 * SR), SR, SR / 2)).toEqual([
      { startSample: 0, endSample: SR },
      { startSample: SR, endSample: 2 * SR },
      { startSample: 2 * SR, endSample: 3 * SR },
      { startSample: 3 * SR, endSample: Math.round(4.3 * SR) },
    ]);
  });

  it('keeps a remainder at or above the minimum as its own window', () => {
    expect(planUtteranceWindows(Math.round(4.6 * SR), SR, SR / 2)).toEqual([
      { startSample: 0, endSample: SR },
      { startSample: SR, endSample: 2 * SR },
      { startSample: 2 * SR, endSample: 3 * SR },
      { startSample: 3 * SR, endSample: 4 * SR },
      { startSample: 4 * SR, endSample: Math.round(4.6 * SR) },
    ]);
  });
});

describe('planSpanWindows', () => {
  it('anchors windows at span boundaries and grids inside each span', () => {
    const spans = [
      { startSample: 0, endSample: 2 * SR },
      { startSample: 3 * SR, endSample: 4.5 * SR },
    ];
    expect(planSpanWindows(spans, SR, SR / 2)).toEqual([
      { startSample: 0, endSample: SR },
      { startSample: SR, endSample: 2 * SR },
      { startSample: 3 * SR, endSample: 4 * SR },
      // 1.5 s remainder is its own window (≥ 0.5 s minimum).
      { startSample: 4 * SR, endSample: Math.round(4.5 * SR) },
    ]);
  });

  it('emits one window per short span', () => {
    const spans = [{ startSample: 100, endSample: 100 + SR / 4 }];
    expect(planSpanWindows(spans, SR, SR / 2)).toEqual([
      { startSample: 100, endSample: 100 + SR / 4 },
    ]);
  });

  it('planSpanWindowsWithGaps adds grid windows over regions no span covers', () => {
    // 0–2 s and 3.5–4 s spanned by the diarizer; head gap (none), a 1.5 s gap
    // between spans, and a 1 s tail gap get their own grid windows.
    const windows = planSpanWindowsWithGaps(
      [
        { startSample: 0, endSample: 2 * SR },
        { startSample: 3.5 * SR, endSample: 4 * SR },
      ],
      5 * SR,
      SR,
      SR / 2,
    );
    expect(windows).toEqual([
      { startSample: 0, endSample: SR },
      { startSample: SR, endSample: 2 * SR },
      // 1.5 s inter-span gap → grid windows
      { startSample: 2 * SR, endSample: 3 * SR },
      { startSample: 3 * SR, endSample: 3.5 * SR },
      // span 3.5–4 s
      { startSample: Math.round(3.5 * SR), endSample: 4 * SR },
      // 1 s tail gap
      { startSample: 4 * SR, endSample: 5 * SR },
    ]);
  });

  it('planSpanWindowsWithGaps skips sub-minimum gaps', () => {
    const windows = planSpanWindowsWithGaps(
      [{ startSample: SR / 4, endSample: 3 * SR }],
      4 * SR,
      SR,
      SR / 2,
    );
    // 0.25 s head gap is below the minimum remainder and must not produce a
    // too-short-to-verify window; the 1 s tail gap does. The 2.75 s span
    // grids into two 1 s windows plus a 0.75 s remainder window.
    expect(windows).toEqual([
      { startSample: SR / 4, endSample: SR + SR / 4 },
      { startSample: SR + SR / 4, endSample: 2 * SR + SR / 4 },
      { startSample: 2 * SR + SR / 4, endSample: 3 * SR },
      { startSample: 3 * SR, endSample: 4 * SR },
    ]);
  });
});

describe('assembleKeepPcm16le', () => {
  const pcm = Buffer.alloc(4 * SR * 2, 0);

  it('concatenates only matching windows in order', () => {
    const windows = planUtteranceWindows(4 * SR, SR, 0);
    const verdicts: VoiceprintGateWindow[] = [
      { startMs: 0, endMs: 1000, same: true, score: 0.8 },
      { startMs: 1000, endMs: 2000, same: false, score: 0.1 },
      { startMs: 2000, endMs: 3000, same: true, score: 0.7 },
      { startMs: 3000, endMs: 4000, same: false, score: 0.2 },
    ];
    const kept = assembleKeepPcm16le(windows, verdicts, pcm)!;
    expect(kept.length).toBe(2 * SR * 2);
    expect(
      kept.equals(Buffer.concat([pcm.subarray(0, SR * 2), pcm.subarray(2 * SR * 2, 3 * SR * 2)])),
    ).toBe(true);
  });

  it('returns undefined when no window matches', () => {
    const windows = planUtteranceWindows(SR, SR, 0);
    const verdicts: VoiceprintGateWindow[] = [{ startMs: 0, endMs: 1000, same: false, score: 0.1 }];
    expect(assembleKeepPcm16le(windows, verdicts, pcm)).toBeUndefined();
  });
});

describe('mergeDiarizeSpans', () => {
  it('merges same-speaker segments across small gaps and drops tiny spans', () => {
    const segments: DiarizeSegment[] = [
      { start: 0.0, end: 1.0, speaker: 0 },
      { start: 1.1, end: 2.0, speaker: 0 }, // 100 ms gap → merged
      { start: 2.05, end: 2.15, speaker: 1 }, // 100 ms span → dropped (< 350 ms)
      { start: 3.0, end: 4.0, speaker: 1 },
    ];
    const spans = mergeDiarizeSpans(segments, SR);
    expect(spans).toEqual([
      { startSample: 0, endSample: 2 * SR, speaker: 0 },
      { startSample: 3 * SR, endSample: 4 * SR, speaker: 1 },
    ]);
  });

  it('keeps different speakers separate even with a zero gap', () => {
    const segments: DiarizeSegment[] = [
      { start: 0.0, end: 1.0, speaker: 2 },
      { start: 1.0, end: 2.0, speaker: 3 },
    ];
    expect(mergeDiarizeSpans(segments, SR)).toEqual([
      { startSample: 0, endSample: SR, speaker: 2 },
      { startSample: SR, endSample: 2 * SR, speaker: 3 },
    ]);
  });

  it('snaps to sample boundaries from seconds', () => {
    const segments: DiarizeSegment[] = [{ start: 0.5, end: 1.25, speaker: 0 }];
    expect(mergeDiarizeSpans(segments, SR)).toEqual([
      { startSample: SR / 2, endSample: Math.round(1.25 * SR), speaker: 0 },
    ]);
  });
});
