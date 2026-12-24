import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VoiceEvalSampleWriter,
  parseVoiceEvalJsonl,
  readVoiceEvalSamples,
  summarizeVoiceEvalSamples,
  type VoiceEvalSample,
} from '../../src/voice/eval-samples.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'voice-eval-'));
  tempDirs.push(dir);
  return dir;
}

function sample(overrides: Partial<VoiceEvalSample> = {}): VoiceEvalSample {
  return {
    version: 1,
    ts: '2026-12-24T00:00:00.000Z',
    kind: 'barge_in_ignored',
    reason: 'backchannel',
    text: '嗯',
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('VoiceEvalSampleWriter', () => {
  it('writes bounded JSONL excerpts, enforces the limit, and never adds audio fields', () => {
    const dir = makeTempDir();
    const writer = new VoiceEvalSampleWriter({ baseDir: dir, limit: 2, maxTextChars: 20 });
    expect(
      writer.record(
        sample({
          kind: 'semantic_max_wait',
          reason: 'incomplete_connector',
          text: '帮我查一下然后' + '很长的内容'.repeat(10),
          waitedMs: 200,
        }),
      ),
    ).toBe(true);
    expect(writer.record(sample({ text: 'ok' }))).toBe(true);
    expect(writer.record(sample({ text: 'third' }))).toBe(false);

    const raw = readFileSync(writer.filePath, 'utf8');
    const lines = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      version: 1,
      kind: 'semantic_max_wait',
      reason: 'incomplete_connector',
      waitedMs: 200,
    });
    expect(String(lines[0]!.text).length).toBeLessThanOrEqual(20);
    expect(lines[0]).not.toHaveProperty('audio');
    expect(lines[0]).not.toHaveProperty('pcm');

    // The file-level limit also holds across writer instances/restarts.
    const next = new VoiceEvalSampleWriter({ baseDir: dir, limit: 2 });
    expect(next.record(sample({ text: 'fourth' }))).toBe(false);
  });

  it('disables writes when limit is zero and tolerates malformed existing files', () => {
    const dir = makeTempDir();
    const writer = new VoiceEvalSampleWriter({ baseDir: dir, limit: 0 });
    expect(writer.record(sample())).toBe(false);
    expect(() => readFileSync(writer.filePath, 'utf8')).toThrow();
  });
});

describe('voice eval sample parsing and summaries', () => {
  it('parses JSONL, skips malformed lines, and reports counts', () => {
    const content = [
      JSON.stringify(sample({ kind: 'barge_in_ignored', reason: 'too_short_duration' })),
      '',
      '{bad json',
      JSON.stringify({ kind: 'unknown', reason: 'x', text: 'x' }),
      JSON.stringify(sample({ kind: 'barge_in_accepted', reason: 'accepted' })),
    ].join('\n');
    const parsed = parseVoiceEvalJsonl(content);
    expect(parsed.samples).toHaveLength(2);
    expect(parsed.invalidLines).toBe(2);

    const dir = makeTempDir();
    const writer = new VoiceEvalSampleWriter({ baseDir: dir, limit: 10 });
    writer.record(sample({ kind: 'semantic_max_wait', reason: 'incomplete_connector' }));
    const read = readVoiceEvalSamples(dir);
    expect(read.files).toHaveLength(1);
    expect(read.samples).toHaveLength(1);
    expect(read.invalidLines).toBe(0);
    expect(readVoiceEvalSamples(join(dir, 'missing')).samples).toEqual([]);
  });

  it('suggests raising max wait after repeated forced semantic waits', () => {
    const samples = [
      sample({ kind: 'semantic_max_wait', reason: 'incomplete_connector', waitedMs: 200 }),
      sample({ kind: 'semantic_max_wait', reason: 'trailing_punctuation', waitedMs: 220 }),
      sample({ kind: 'barge_in_ignored', reason: 'backchannel', text: '嗯' }),
    ];
    const summary = summarizeVoiceEvalSamples(samples);
    expect(summary.total).toBe(3);
    expect(summary.byKind).toMatchObject({
      semantic_max_wait: 2,
      barge_in_ignored: 1,
    });
    expect(summary.semanticMaxWait).toMatchObject({ count: 2 });
    const maxWait = summary.suggestions.find((s) => s.field === 'maxEndpointSilenceMs');
    expect(maxWait).toMatchObject({ current: 1500, suggested: 1800, sampleCount: 2 });
  });

  it('suggests threshold decreases for substantive ignored barge-ins and increases for risky accepted ones', () => {
    const ignored = summarizeVoiceEvalSamples([
      sample({
        kind: 'barge_in_ignored',
        reason: 'too_short_duration',
        speechDurationMs: 280,
        contentStrength: 0.8,
      }),
      sample({
        kind: 'barge_in_ignored',
        reason: 'too_short_duration',
        speechDurationMs: 300,
        contentStrength: 0.9,
      }),
    ]);
    const lower = ignored.suggestions.find((s) => s.field === 'interruptionMinDurationMs');
    expect(lower).toMatchObject({ current: 350, suggested: 250, sampleCount: 2 });

    const accepted = summarizeVoiceEvalSamples([
      sample({
        kind: 'barge_in_accepted',
        reason: 'accepted',
        speechDurationMs: 300,
        contentStrength: 0.3,
      }),
      sample({
        kind: 'barge_in_accepted',
        reason: 'accepted',
        speechDurationMs: 320,
        contentStrength: 0.25,
      }),
    ]);
    const raise = accepted.suggestions.find((s) => s.field === 'interruptionMinDurationMs');
    expect(raise).toMatchObject({ current: 350, suggested: 500, sampleCount: 2 });
    expect(accepted.suggestions.find((s) => s.field === 'adaptiveInterruption')).toMatchObject({
      current: false,
      suggested: true,
    });
  });
});
