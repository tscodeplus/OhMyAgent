/**
 * Opt-in JSONL samples for voice endpoint and interruption tuning.
 *
 * Records lightweight decision metadata (bounded transcript excerpts, timings,
 * reasons) under `<data>/voice-eval/samples.jsonl` so mis-truncation and
 * false/ignored barge-in cases can be replayed and threshold-tuned later.
 * Raw audio is never recorded.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { dataPath } from '../shared/agent-home.js';
import type { TurnDetectionConfig } from './config.js';
import type { VoiceLogger } from './types.js';
import { adaptVoiceLogger } from './logging.js';

export type VoiceEvalSampleKind = 'semantic_max_wait' | 'barge_in_ignored' | 'barge_in_accepted';

export type VoiceEvalBargeOutcome = 'ignored' | 'accepted';
export type VoiceEvalMaxWaitCause = 'timer' | 'acoustic';

export interface VoiceEvalSample {
  version: 1;
  ts: string;
  kind: VoiceEvalSampleKind;
  reason: string;
  text: string;
  callId?: string;
  outcome?: VoiceEvalBargeOutcome;
  cause?: VoiceEvalMaxWaitCause;
  language?: string;
  vadLocation?: 'server' | 'client';
  silenceMs?: number;
  waitedMs?: number;
  maxEndpointSilenceMs?: number;
  speechDurationMs?: number;
  spokenChars?: number;
  spokenWords?: number;
  substantiveChars?: number;
  contentStrength?: number;
  requiredDurationMs?: number;
  requiredChars?: number;
  adaptive?: boolean;
  recentFalseInterruptions?: number;
  backchannel?: boolean;
  fillerOnly?: boolean;
  backgroundLikely?: boolean;
}

export interface VoiceEvalSampleSink {
  record(sample: VoiceEvalSample): boolean | void;
}

export interface VoiceEvalSampleWriterOptions {
  /** Directory or explicit JSONL file override (default `<data>/voice-eval`). */
  baseDir?: string;
  filePath?: string;
  /** Maximum samples in the JSONL file (across restarts); 0 disables writes. */
  limit?: number;
  /** Maximum transcript excerpt characters stored per sample. */
  maxTextChars?: number;
  logger?: VoiceLogger;
}

function capString(value: string, max: number): string {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 1))}…`;
}

function finiteNumber(value: number | undefined, max = 1_000_000): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(max, value));
}

function buildRecord(sample: VoiceEvalSample, maxTextChars: number): VoiceEvalSample {
  const record: VoiceEvalSample = {
    version: 1,
    ts: sample.ts || new Date().toISOString(),
    kind: sample.kind,
    reason: capString(sample.reason, 64) || 'unknown',
    text: capString(sample.text, maxTextChars),
  };
  if (sample.callId) record.callId = capString(sample.callId, 80);
  if (sample.outcome) record.outcome = sample.outcome;
  if (sample.cause) record.cause = sample.cause;
  if (sample.language) record.language = capString(sample.language, 24);
  if (sample.vadLocation) record.vadLocation = sample.vadLocation;
  const silenceMs = finiteNumber(sample.silenceMs);
  if (silenceMs !== undefined) record.silenceMs = silenceMs;
  const waitedMs = finiteNumber(sample.waitedMs);
  if (waitedMs !== undefined) record.waitedMs = waitedMs;
  const maxEndpointSilenceMs = finiteNumber(sample.maxEndpointSilenceMs);
  if (maxEndpointSilenceMs !== undefined) record.maxEndpointSilenceMs = maxEndpointSilenceMs;
  const speechDurationMs = finiteNumber(sample.speechDurationMs);
  if (speechDurationMs !== undefined) record.speechDurationMs = speechDurationMs;
  const spokenChars = finiteNumber(sample.spokenChars, 100_000);
  if (spokenChars !== undefined) record.spokenChars = spokenChars;
  const spokenWords = finiteNumber(sample.spokenWords, 100_000);
  if (spokenWords !== undefined) record.spokenWords = spokenWords;
  const substantiveChars = finiteNumber(sample.substantiveChars, 100_000);
  if (substantiveChars !== undefined) record.substantiveChars = substantiveChars;
  const contentStrength = finiteNumber(sample.contentStrength, 1);
  if (contentStrength !== undefined) record.contentStrength = contentStrength;
  const requiredDurationMs = finiteNumber(sample.requiredDurationMs);
  if (requiredDurationMs !== undefined) record.requiredDurationMs = requiredDurationMs;
  const requiredChars = finiteNumber(sample.requiredChars, 100_000);
  if (requiredChars !== undefined) record.requiredChars = requiredChars;
  if (typeof sample.adaptive === 'boolean') record.adaptive = sample.adaptive;
  const recentFalseInterruptions = finiteNumber(sample.recentFalseInterruptions, 1000);
  if (recentFalseInterruptions !== undefined) {
    record.recentFalseInterruptions = recentFalseInterruptions;
  }
  if (typeof sample.backchannel === 'boolean') record.backchannel = sample.backchannel;
  if (typeof sample.fillerOnly === 'boolean') record.fillerOnly = sample.fillerOnly;
  if (typeof sample.backgroundLikely === 'boolean') {
    record.backgroundLikely = sample.backgroundLikely;
  }
  return record;
}

/** Append-only JSONL writer with a total file sample cap and text truncation. */
export class VoiceEvalSampleWriter implements VoiceEvalSampleSink {
  readonly filePath: string;
  private readonly limit: number;
  private readonly maxTextChars: number;
  private readonly logger?: VoiceLogger;
  private written = 0;
  private countedExisting = false;

  constructor(options: VoiceEvalSampleWriterOptions = {}) {
    const baseDir = options.baseDir ?? dataPath('voice-eval');
    this.filePath = options.filePath ?? join(baseDir, 'samples.jsonl');
    this.limit = Math.max(0, Math.floor(options.limit ?? 200));
    this.maxTextChars = Math.max(20, Math.floor(options.maxTextChars ?? 240));
    const logger = adaptVoiceLogger(options.logger);
    if (logger) this.logger = logger;
  }

  private countExistingLines(): void {
    if (this.countedExisting) return;
    this.countedExisting = true;
    if (this.limit <= 0 || !existsSync(this.filePath)) return;
    try {
      const content = readFileSync(this.filePath, 'utf8');
      if (!content) return;
      let lines = 0;
      for (let i = 0; i < content.length; i++) {
        if (content.charCodeAt(i) === 10) lines++;
      }
      if (!content.endsWith('\n')) lines++;
      this.written = lines;
    } catch {
      this.written = 0;
    }
  }

  record(sample: VoiceEvalSample): boolean {
    if (this.limit <= 0) return false;
    this.countExistingLines();
    if (this.written >= this.limit) return false;
    try {
      const record = buildRecord(sample, this.maxTextChars);
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
      this.written++;
      return true;
    } catch (err) {
      this.logger?.warn?.('voice eval sample write failed', err);
      return false;
    }
  }
}

const SAMPLE_KINDS: ReadonlySet<string> = new Set([
  'semantic_max_wait',
  'barge_in_ignored',
  'barge_in_accepted',
]);

function strField(obj: Record<string, unknown>, key: string): string | undefined {
  return typeof obj[key] === 'string' ? (obj[key] as string) : undefined;
}

function numField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function boolField(obj: Record<string, unknown>, key: string): boolean | undefined {
  return typeof obj[key] === 'boolean' ? (obj[key] as boolean) : undefined;
}

function parseSample(value: unknown): VoiceEvalSample | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const kind = strField(obj, 'kind');
  if (!kind || !SAMPLE_KINDS.has(kind)) return undefined;
  const sample: VoiceEvalSample = {
    version: 1,
    ts: strField(obj, 'ts') ?? '',
    kind: kind as VoiceEvalSampleKind,
    reason: strField(obj, 'reason') ?? 'unknown',
    text: strField(obj, 'text') ?? '',
  };
  const callId = strField(obj, 'callId');
  if (callId) sample.callId = callId;
  const outcome = strField(obj, 'outcome');
  if (outcome === 'ignored' || outcome === 'accepted') sample.outcome = outcome;
  const cause = strField(obj, 'cause');
  if (cause === 'timer' || cause === 'acoustic') sample.cause = cause;
  const language = strField(obj, 'language');
  if (language) sample.language = language;
  const vadLocation = strField(obj, 'vadLocation');
  if (vadLocation === 'server' || vadLocation === 'client') sample.vadLocation = vadLocation;
  const numberKeys = [
    'silenceMs',
    'waitedMs',
    'maxEndpointSilenceMs',
    'speechDurationMs',
    'spokenChars',
    'spokenWords',
    'substantiveChars',
    'contentStrength',
    'requiredDurationMs',
    'requiredChars',
    'recentFalseInterruptions',
  ] as const;
  for (const key of numberKeys) {
    const value = numField(obj, key);
    if (value !== undefined) sample[key] = value;
  }
  for (const key of ['adaptive', 'backchannel', 'fillerOnly', 'backgroundLikely'] as const) {
    const value = boolField(obj, key);
    if (value !== undefined) sample[key] = value;
  }
  return sample;
}

export interface ParsedVoiceEvalJsonl {
  samples: VoiceEvalSample[];
  invalidLines: number;
}

/** Parse a JSONL string, skipping blank/malformed lines without throwing. */
export function parseVoiceEvalJsonl(content: string): ParsedVoiceEvalJsonl {
  const samples: VoiceEvalSample[] = [];
  let invalidLines = 0;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const sample = parseSample(JSON.parse(trimmed));
      if (sample) samples.push(sample);
      else invalidLines++;
    } catch {
      invalidLines++;
    }
  }
  return { samples, invalidLines };
}

export interface VoiceEvalReadResult extends ParsedVoiceEvalJsonl {
  files: string[];
}

function collectJsonlFiles(target: string): string[] {
  if (!existsSync(target)) return [];
  try {
    const stats = statSync(target);
    if (stats.isFile()) return [target];
    if (!stats.isDirectory()) return [];
    return readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl'))
      .map((entry) => join(target, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/** Read all JSONL samples under a directory (or a single file). */
export function readVoiceEvalSamples(target: string = dataPath('voice-eval')): VoiceEvalReadResult {
  const files = collectJsonlFiles(target);
  const samples: VoiceEvalSample[] = [];
  let invalidLines = 0;
  for (const file of files) {
    try {
      const parsed = parseVoiceEvalJsonl(readFileSync(file, 'utf8'));
      samples.push(...parsed.samples);
      invalidLines += parsed.invalidLines;
    } catch {
      invalidLines++;
    }
  }
  return { samples, invalidLines, files };
}

export interface StatsSummary {
  count: number;
  avg?: number;
  p50?: number;
  p95?: number;
  max?: number;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

function summarizeNumbers(values: number[]): StatsSummary {
  if (values.length === 0) return { count: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    avg: round(sum / sorted.length),
    p50: round(percentile(sorted, 0.5)!),
    p95: round(percentile(sorted, 0.95)!),
    max: round(sorted[sorted.length - 1]!),
  };
}

export type ThresholdSuggestionField =
  | 'maxEndpointSilenceMs'
  | 'interruptionMinDurationMs'
  | 'interruptionMinChars'
  | 'adaptiveInterruption';

export interface ThresholdSuggestion {
  field: ThresholdSuggestionField;
  current: number | boolean;
  suggested: number | boolean;
  reason: string;
  sampleCount: number;
}

export interface VoiceEvalSummary {
  total: number;
  invalidLines: number;
  files: string[];
  byKind: Record<string, number>;
  byReason: Record<string, number>;
  adaptiveSamples: number;
  semanticMaxWait: StatsSummary;
  ignoredBargeIn: {
    count: number;
    byReason: Record<string, number>;
    durationMs: StatsSummary;
    contentStrength: StatsSummary;
  };
  acceptedBargeIn: {
    count: number;
    durationMs: StatsSummary;
    contentStrength: StatsSummary;
  };
  suggestions: ThresholdSuggestion[];
}

export interface SummarizeVoiceEvalOptions {
  current?: Partial<
    Pick<
      TurnDetectionConfig,
      | 'maxEndpointSilenceMs'
      | 'interruptionMinDurationMs'
      | 'interruptionMinChars'
      | 'adaptiveInterruption'
    >
  >;
  invalidLines?: number;
  files?: string[];
}

function countBy(
  samples: VoiceEvalSample[],
  key: (sample: VoiceEvalSample) => string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const sample of samples) {
    const value = key(sample);
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

/** Summarize samples and produce conservative threshold-adjustment hints. */
export function summarizeVoiceEvalSamples(
  samples: VoiceEvalSample[],
  options: SummarizeVoiceEvalOptions = {},
): VoiceEvalSummary {
  const current = {
    maxEndpointSilenceMs: options.current?.maxEndpointSilenceMs ?? 1500,
    interruptionMinDurationMs: options.current?.interruptionMinDurationMs ?? 350,
    interruptionMinChars: options.current?.interruptionMinChars ?? 2,
    adaptiveInterruption: options.current?.adaptiveInterruption ?? false,
  };

  const semantic = samples.filter((sample) => sample.kind === 'semantic_max_wait');
  const ignored = samples.filter((sample) => sample.kind === 'barge_in_ignored');
  const accepted = samples.filter((sample) => sample.kind === 'barge_in_accepted');
  const suggestions: ThresholdSuggestion[] = [];

  // Forced semantic waits while the partial still looked incomplete point at
  // either a too-short wait budget or a missing connector pattern.
  const forcedIncomplete = semantic.filter(
    (sample) => sample.reason !== 'max_wait' && sample.reason !== 'empty',
  );
  if (forcedIncomplete.length >= 2 && forcedIncomplete.length * 2 >= semantic.length) {
    suggestions.push({
      field: 'maxEndpointSilenceMs',
      current: current.maxEndpointSilenceMs,
      suggested: current.maxEndpointSilenceMs + 300,
      reason:
        `${forcedIncomplete.length} semantic max-waits fired while the partial still looked ` +
        'unfinished; consider a longer wait budget or richer connector patterns.',
      sampleCount: forcedIncomplete.length,
    });
  }

  // Ignored threshold rejections with substantive content suggest the
  // baseline threshold may be too strict.
  const thresholdIgnored = ignored.filter(
    (sample) => sample.reason === 'too_short_duration' || sample.reason === 'too_few_chars',
  );
  const durationIgnoredStrong = thresholdIgnored.filter(
    (sample) => sample.reason === 'too_short_duration' && (sample.contentStrength ?? 0) >= 0.5,
  );
  const charIgnoredStrong = thresholdIgnored.filter(
    (sample) => sample.reason === 'too_few_chars' && (sample.contentStrength ?? 0) >= 0.5,
  );

  // Accepted low-strength/short barge-ins suggest the baseline is too loose
  // (or adaptive mode would help).
  const riskyAccepted = accepted.filter((sample) => {
    const strength = sample.contentStrength ?? 1;
    const duration = sample.speechDurationMs;
    return (
      strength < 0.5 ||
      (typeof duration === 'number' &&
        duration <= current.interruptionMinDurationMs &&
        strength < 0.75)
    );
  });

  if (riskyAccepted.length >= 2 && riskyAccepted.length > durationIgnoredStrong.length) {
    suggestions.push({
      field: 'interruptionMinDurationMs',
      current: current.interruptionMinDurationMs,
      suggested: current.interruptionMinDurationMs + 150,
      reason:
        `${riskyAccepted.length} accepted barge-ins were short or low-content; ` +
        'raise the minimum duration or enable adaptive interruption.',
      sampleCount: riskyAccepted.length,
    });
  } else if (durationIgnoredStrong.length >= 2) {
    const suggested = Math.max(150, current.interruptionMinDurationMs - 100);
    if (suggested < current.interruptionMinDurationMs) {
      suggestions.push({
        field: 'interruptionMinDurationMs',
        current: current.interruptionMinDurationMs,
        suggested,
        reason:
          `${durationIgnoredStrong.length} substantive barge-ins were ignored only by ` +
          'duration; consider lowering interruptionMinDurationMs slightly.',
        sampleCount: durationIgnoredStrong.length,
      });
    }
  }

  if (charIgnoredStrong.length >= 2 && current.interruptionMinChars > 1) {
    suggestions.push({
      field: 'interruptionMinChars',
      current: current.interruptionMinChars,
      suggested: Math.max(1, current.interruptionMinChars - 1),
      reason:
        `${charIgnoredStrong.length} substantive barge-ins were ignored by length; ` +
        'consider lowering interruptionMinChars by one.',
      sampleCount: charIgnoredStrong.length,
    });
  }

  if (riskyAccepted.length >= 2 && !current.adaptiveInterruption) {
    suggestions.push({
      field: 'adaptiveInterruption',
      current: current.adaptiveInterruption,
      suggested: true,
      reason:
        `${riskyAccepted.length} low-strength barge-ins were accepted; adaptive mode ` +
        'tightens weak/filler/background interruptions while allowing clear speech slightly earlier.',
      sampleCount: riskyAccepted.length,
    });
  }

  return {
    total: samples.length,
    invalidLines: options.invalidLines ?? 0,
    files: options.files ?? [],
    byKind: countBy(samples, (sample) => sample.kind),
    byReason: countBy(samples, (sample) => `${sample.kind}:${sample.reason}`),
    adaptiveSamples: samples.filter((sample) => sample.adaptive === true).length,
    semanticMaxWait: summarizeNumbers(
      semantic
        .map((sample) => sample.waitedMs)
        .filter((value): value is number => typeof value === 'number'),
    ),
    ignoredBargeIn: {
      count: ignored.length,
      byReason: countBy(ignored, (sample) => sample.reason),
      durationMs: summarizeNumbers(
        ignored
          .map((sample) => sample.speechDurationMs)
          .filter((value): value is number => typeof value === 'number'),
      ),
      contentStrength: summarizeNumbers(
        ignored
          .map((sample) => sample.contentStrength)
          .filter((value): value is number => typeof value === 'number'),
      ),
    },
    acceptedBargeIn: {
      count: accepted.length,
      durationMs: summarizeNumbers(
        accepted
          .map((sample) => sample.speechDurationMs)
          .filter((value): value is number => typeof value === 'number'),
      ),
      contentStrength: summarizeNumbers(
        accepted
          .map((sample) => sample.contentStrength)
          .filter((value): value is number => typeof value === 'number'),
      ),
    },
    suggestions,
  };
}
