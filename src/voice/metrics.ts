/**
 * Process-wide voice metrics for observability and replay evaluation.
 *
 * Counters/histograms stay in memory (bounded by fixed label keys) and are
 * exposed through `GET /api/voice/metrics` plus `voice metrics <json>` logs.
 * The collector never stores audio or transcript text.
 */

export type VoiceMetricCounter = keyof VoiceMetricCounters;

export interface VoiceMetricCounters {
  callsStarted: number;
  callsEnded: number;
  callsFailed: number;
  vadSpeechStarts: number;
  vadSpeechEnds: number;
  vadFalseStarts: number;
  bargeIns: number;
  falseBargeIns: number;
  semanticMaxWaits: number;
  evalSamplesRecorded: number;
  pttUtterances: number;
  asrPartials: number;
  asrRetries: number;
  asrFallbacks: number;
  ttsRetries: number;
  ttsFallbacks: number;
  isolationBlocks: number;
  /** Voiceprint gate windows kept as owner speech (window gate). */
  voiceprintWindowsKept: number;
  /** Voiceprint gate windows cut as non-owner speech (window gate). */
  voiceprintWindowsCut: number;
  /** Mixed utterances replayed to STT with only the owner spans. */
  voiceprintReplays: number;
  providerErrors: number;
  dialogueDigests: number;
  dialogueDigestFallbacks: number;
  dialogueNarrations: number;
  dialogueNarrationSkipped: number;
  dialogueStatusQueries: number;
  dialogueMicroAcks: number;
  dialogueDigestRejections: number;
}

export interface VoiceMetricHistograms {
  speechEndToAsrFinalMs: number;
  asrFinalToTurnStartMs: number;
  turnStartToFirstTextMs: number;
  turnStartToFirstAnswerAudioStartMs: number;
  turnStartToFirstAnswerChunkMs: number;
  speechEndToFirstAnswerChunkMs: number;
  vadFrameInferenceMs: number;
  semanticEndpointWaitMs: number;
  dialogueDigestMs: number;
  dialogueNarrationIntervalMs: number;
  dialogueStatusAnswerMs: number;
  dialogueInterjectionAckMs: number;
  dialogueNarrationToChunkMs: number;
}

export type VoiceMetricHistogram = keyof VoiceMetricHistograms;

const COUNTER_KEYS: readonly VoiceMetricCounter[] = [
  'callsStarted',
  'callsEnded',
  'callsFailed',
  'vadSpeechStarts',
  'vadSpeechEnds',
  'vadFalseStarts',
  'bargeIns',
  'falseBargeIns',
  'semanticMaxWaits',
  'evalSamplesRecorded',
  'pttUtterances',
  'asrPartials',
  'asrRetries',
  'asrFallbacks',
  'ttsRetries',
  'ttsFallbacks',
  'isolationBlocks',
  'providerErrors',
  'dialogueDigests',
  'dialogueDigestFallbacks',
  'dialogueNarrations',
  'dialogueNarrationSkipped',
  'dialogueStatusQueries',
  'dialogueMicroAcks',
  'dialogueDigestRejections',
];

const HISTOGRAM_KEYS: readonly VoiceMetricHistogram[] = [
  'speechEndToAsrFinalMs',
  'asrFinalToTurnStartMs',
  'turnStartToFirstTextMs',
  'turnStartToFirstAnswerAudioStartMs',
  'turnStartToFirstAnswerChunkMs',
  'speechEndToFirstAnswerChunkMs',
  'vadFrameInferenceMs',
  'semanticEndpointWaitMs',
  'dialogueDigestMs',
  'dialogueNarrationIntervalMs',
  'dialogueStatusAnswerMs',
  'dialogueInterjectionAckMs',
  'dialogueNarrationToChunkMs',
];

export interface HistogramSummary {
  count: number;
  min?: number;
  p50?: number;
  p95?: number;
  max?: number;
  avg?: number;
}

export interface VoiceMetricsSnapshot {
  timestamp: number;
  counters: VoiceMetricCounters;
  histograms: Record<VoiceMetricHistogram, HistogramSummary>;
  errors: Record<string, number>;
}

const MAX_SAMPLES_PER_HISTOGRAM = 512;
const MAX_ERROR_CODES = 64;

function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

function summarize(values: number[]): HistogramSummary {
  if (values.length === 0) return { count: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const round = (v: number): number => Math.round(v * 100) / 100;
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  const p50 = percentile(sorted, 0.5)!;
  const p95 = percentile(sorted, 0.95)!;
  return {
    count: sorted.length,
    min: round(min),
    p50: round(p50),
    p95: round(p95),
    max: round(max),
    avg: round(sum / sorted.length),
  };
}

export class VoiceMetricsCollector {
  private counters: VoiceMetricCounters = emptyCounters();
  private histograms: Record<VoiceMetricHistogram, number[]> = emptyHistograms();
  private errors: Record<string, number> = {};
  private readonly maxSamples: number;

  constructor(options: { maxSamples?: number } = {}) {
    this.maxSamples = Math.max(16, options.maxSamples ?? MAX_SAMPLES_PER_HISTOGRAM);
  }

  inc(counter: VoiceMetricCounter, delta = 1): void {
    if (!COUNTER_KEYS.includes(counter)) return;
    if (!Number.isFinite(delta)) return;
    this.counters[counter] += delta;
  }

  observe(histogram: VoiceMetricHistogram, valueMs: number): void {
    if (!HISTOGRAM_KEYS.includes(histogram)) return;
    if (!Number.isFinite(valueMs) || valueMs < 0) return;
    const values = this.histograms[histogram];
    values.push(valueMs);
    if (values.length > this.maxSamples) values.shift();
  }

  recordError(code: string): void {
    const key = code.slice(0, 64) || 'unknown';
    if (!(key in this.errors) && Object.keys(this.errors).length >= MAX_ERROR_CODES) return;
    this.errors[key] = (this.errors[key] ?? 0) + 1;
  }

  snapshot(): VoiceMetricsSnapshot {
    const histograms = {} as Record<VoiceMetricHistogram, HistogramSummary>;
    for (const key of HISTOGRAM_KEYS) histograms[key] = summarize(this.histograms[key]);
    return {
      timestamp: Date.now(),
      counters: { ...this.counters },
      histograms,
      errors: { ...this.errors },
    };
  }

  reset(): void {
    this.counters = emptyCounters();
    this.histograms = emptyHistograms();
    this.errors = {};
  }
}

function emptyCounters(): VoiceMetricCounters {
  return {
    callsStarted: 0,
    callsEnded: 0,
    callsFailed: 0,
    vadSpeechStarts: 0,
    vadSpeechEnds: 0,
    vadFalseStarts: 0,
    bargeIns: 0,
    falseBargeIns: 0,
    semanticMaxWaits: 0,
    evalSamplesRecorded: 0,
    pttUtterances: 0,
    asrPartials: 0,
    asrRetries: 0,
    asrFallbacks: 0,
    ttsRetries: 0,
    ttsFallbacks: 0,
    isolationBlocks: 0,
    voiceprintWindowsKept: 0,
    voiceprintWindowsCut: 0,
    voiceprintReplays: 0,
    providerErrors: 0,
    dialogueDigests: 0,
    dialogueDigestFallbacks: 0,
    dialogueNarrations: 0,
    dialogueNarrationSkipped: 0,
    dialogueStatusQueries: 0,
    dialogueMicroAcks: 0,
    dialogueDigestRejections: 0,
  };
}

function emptyHistograms(): Record<VoiceMetricHistogram, number[]> {
  return {
    speechEndToAsrFinalMs: [],
    asrFinalToTurnStartMs: [],
    turnStartToFirstTextMs: [],
    turnStartToFirstAnswerAudioStartMs: [],
    turnStartToFirstAnswerChunkMs: [],
    speechEndToFirstAnswerChunkMs: [],
    vadFrameInferenceMs: [],
    semanticEndpointWaitMs: [],
    dialogueDigestMs: [],
    dialogueNarrationIntervalMs: [],
    dialogueStatusAnswerMs: [],
    dialogueInterjectionAckMs: [],
    dialogueNarrationToChunkMs: [],
  };
}

/** Process-wide metrics shared by all calls; tests may construct their own collector. */
export const voiceMetrics = new VoiceMetricsCollector();
