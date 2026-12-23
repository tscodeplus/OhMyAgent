import { describe, expect, it } from 'vitest';
import { VoiceMetricsCollector } from '../../src/voice/metrics.js';

describe('VoiceMetricsCollector', () => {
  it('aggregates counters, error labels and histogram percentiles', () => {
    const metrics = new VoiceMetricsCollector({ maxSamples: 16 });
    metrics.inc('callsStarted');
    metrics.inc('bargeIns', 2);
    metrics.observe('turnStartToFirstTextMs', 100);
    metrics.observe('turnStartToFirstTextMs', 300);
    metrics.observe('turnStartToFirstTextMs', 200);
    metrics.recordError('asr_error');
    metrics.recordError('asr_error');
    const snap = metrics.snapshot();
    expect(snap.counters.callsStarted).toBe(1);
    expect(snap.counters.bargeIns).toBe(2);
    expect(snap.errors.asr_error).toBe(2);
    expect(snap.histograms.turnStartToFirstTextMs).toMatchObject({
      count: 3,
      min: 100,
      max: 300,
      avg: 200,
      p50: 200,
    });
    metrics.reset();
    expect(metrics.snapshot().counters.callsStarted).toBe(0);
    expect(metrics.snapshot().histograms.turnStartToFirstTextMs).toEqual({ count: 0 });
  });

  it('ignores invalid samples and bounds memory', () => {
    const metrics = new VoiceMetricsCollector({ maxSamples: 16 });
    metrics.observe('speechEndToAsrFinalMs', Number.NaN);
    metrics.observe('speechEndToAsrFinalMs', -1);
    for (let i = 0; i < 100; i++) metrics.observe('speechEndToAsrFinalMs', i);
    expect(metrics.snapshot().histograms.speechEndToAsrFinalMs.count).toBe(16);
  });
});
