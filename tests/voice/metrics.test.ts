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

  it('tracks dialogue counters and histograms and resets them', () => {
    const metrics = new VoiceMetricsCollector({ maxSamples: 16 });
    const dialogueCounters = [
      'dialogueDigests',
      'dialogueDigestFallbacks',
      'dialogueNarrations',
      'dialogueNarrationSkipped',
      'dialogueStatusQueries',
      'dialogueMicroAcks',
      'dialogueDigestRejections',
    ] as const;
    for (const counter of dialogueCounters) metrics.inc(counter);
    metrics.observe('dialogueDigestMs', 100);
    metrics.observe('dialogueDigestMs', 300);
    metrics.observe('dialogueDigestMs', 200);
    metrics.observe('dialogueNarrationIntervalMs', 5000);
    metrics.observe('dialogueStatusAnswerMs', 250);
    metrics.observe('dialogueInterjectionAckMs', 300);
    metrics.observe('dialogueNarrationToChunkMs', 400);
    const snap = metrics.snapshot();
    for (const counter of dialogueCounters) expect(snap.counters[counter]).toBe(1);
    expect(snap.histograms.dialogueDigestMs).toMatchObject({
      count: 3,
      min: 100,
      max: 300,
      avg: 200,
      p50: 200,
      p95: 300,
    });
    expect(snap.histograms.dialogueNarrationIntervalMs.count).toBe(1);
    expect(snap.histograms.dialogueStatusAnswerMs.count).toBe(1);
    expect(snap.histograms.dialogueInterjectionAckMs.count).toBe(1);
    expect(snap.histograms.dialogueNarrationToChunkMs.count).toBe(1);
    metrics.reset();
    const reset = metrics.snapshot();
    for (const counter of dialogueCounters) expect(reset.counters[counter]).toBe(0);
    for (const histogram of [
      'dialogueDigestMs',
      'dialogueNarrationIntervalMs',
      'dialogueStatusAnswerMs',
      'dialogueInterjectionAckMs',
      'dialogueNarrationToChunkMs',
    ] as const) {
      expect(reset.histograms[histogram]).toEqual({ count: 0 });
    }
  });

  it('ignores invalid samples and bounds memory', () => {
    const metrics = new VoiceMetricsCollector({ maxSamples: 16 });
    metrics.observe('speechEndToAsrFinalMs', Number.NaN);
    metrics.observe('speechEndToAsrFinalMs', -1);
    for (let i = 0; i < 100; i++) metrics.observe('speechEndToAsrFinalMs', i);
    expect(metrics.snapshot().histograms.speechEndToAsrFinalMs.count).toBe(16);
  });

  it('accepts every declared counter key so the schema cannot drift from inc()', () => {
    const metrics = new VoiceMetricsCollector();
    metrics.inc('voiceprintWindowsKept');
    metrics.inc('voiceprintWindowsCut');
    metrics.inc('voiceprintReplays');
    const { counters } = metrics.snapshot();
    expect(counters.voiceprintWindowsKept).toBe(1);
    expect(counters.voiceprintWindowsCut).toBe(1);
    expect(counters.voiceprintReplays).toBe(1);
  });
});
