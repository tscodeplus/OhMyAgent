import { describe, expect, it } from 'vitest';
import { voiceSectionSchema } from '../../src/voice/config.js';

describe('voice config schema', () => {
  it('keeps client VAD defaults and drops removed config knobs', () => {
    const parsed = voiceSectionSchema.parse({});
    expect(parsed.vad.location).toBe('client');
    expect(parsed.uplinkMode).toBe('continuous');
    expect(parsed.reconnectGraceMs).toBe(20_000);
    expect(parsed).not.toHaveProperty('realtimeTimeouts');
    expect(parsed.output).not.toHaveProperty('voiceApproval');
    // Knobs still supported by the runtime remain.
    expect(parsed.vad.prerollMs).toBe(320);
    expect(parsed.turnDetection.interruptionMinDurationMs).toBe(350);
    // New semantic/adaptive/eval knobs stay opt-in with conservative defaults.
    expect(parsed.turnDetection.adaptiveInterruption).toBe(false);
    expect(parsed.turnDetection.evalSamplesEnabled).toBe(false);
    expect(parsed.turnDetection.evalSampleLimit).toBe(200);
    expect(parsed.turnDetection.evalSampleMaxChars).toBe(240);
    expect(parsed.isolation.strength).toBe(0.5);
    // Quiet isolation bypass defaults are conservative: very low threshold and
    // a trailing hangover before inference is skipped.
    expect(parsed.isolation.quietBypass).toBe(true);
    expect(parsed.isolation.quietBypassThresholdDbfs).toBe(-55);
    expect(parsed.isolation.quietBypassHangoverMs).toBe(400);
  });

  it('accepts quiet isolation bypass overrides and rejects out-of-range values', () => {
    const parsed = voiceSectionSchema.parse({
      isolation: {
        quietBypass: false,
        quietBypassThresholdDbfs: -45,
        quietBypassHangoverMs: 150,
      },
    });
    expect(parsed.isolation.quietBypass).toBe(false);
    expect(parsed.isolation.quietBypassThresholdDbfs).toBe(-45);
    expect(parsed.isolation.quietBypassHangoverMs).toBe(150);

    expect(
      voiceSectionSchema.safeParse({ isolation: { quietBypassThresholdDbfs: 5 } }).success,
    ).toBe(false);
    expect(
      voiceSectionSchema.safeParse({ isolation: { quietBypassThresholdDbfs: -101 } }).success,
    ).toBe(false);
    expect(
      voiceSectionSchema.safeParse({ isolation: { quietBypassHangoverMs: -1 } }).success,
    ).toBe(false);
  });

  it('accepts server VAD with continuous uplink (explicit or defaulted)', () => {
    const explicit = voiceSectionSchema.parse({
      enabled: true,
      vad: { location: 'server' },
      uplinkMode: 'continuous',
    });
    expect(explicit.vad.location).toBe('server');
    expect(explicit.uplinkMode).toBe('continuous');

    const defaulted = voiceSectionSchema.parse({ vad: { location: 'server' } });
    expect(defaulted.uplinkMode).toBe('continuous');
  });

  it('rejects server VAD with gated uplink with a clear message', () => {
    const result = voiceSectionSchema.safeParse({
      enabled: true,
      vad: { location: 'server' },
      uplinkMode: 'gated',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(['uplinkMode']);
      expect(result.error.issues.map((issue) => issue.message).join(' ')).toMatch(
        /server VAD requires continuous audio upload/,
      );
    }
  });

  it('accepts client VAD with gated uplink', () => {
    const parsed = voiceSectionSchema.parse({
      vad: { location: 'client' },
      uplinkMode: 'gated',
    });
    expect(parsed.vad.location).toBe('client');
    expect(parsed.uplinkMode).toBe('gated');
  });

  it('strips stale realtimeTimeouts and output.voiceApproval keys from old configs', () => {
    const parsed = voiceSectionSchema.parse({
      realtimeTimeouts: { connectMs: 5000 },
      output: { voiceApproval: true },
    });
    expect(parsed).not.toHaveProperty('realtimeTimeouts');
    expect(parsed.output).not.toHaveProperty('voiceApproval');
  });

  it('validates reconnectGraceMs as a non-negative integer', () => {
    expect(voiceSectionSchema.parse({ reconnectGraceMs: 0 }).reconnectGraceMs).toBe(0);
    expect(voiceSectionSchema.parse({ reconnectGraceMs: 15000 }).reconnectGraceMs).toBe(15000);
    expect(() => voiceSectionSchema.parse({ reconnectGraceMs: -1 })).toThrow();
  });
});
