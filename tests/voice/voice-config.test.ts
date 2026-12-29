import { describe, expect, it } from 'vitest';
import { voiceSectionSchema } from '../../src/voice/config.js';

describe('voice config schema', () => {
  it('defaults to server VAD and drops removed config knobs', () => {
    const parsed = voiceSectionSchema.parse({});
    expect(parsed.vad.location).toBe('server');
    expect(parsed.uplinkMode).toBe('continuous');
    expect(parsed.reconnectGraceMs).toBe(20_000);
    expect(parsed).not.toHaveProperty('realtimeTimeouts');
    expect(parsed.output.voiceApproval).toBe(false);
    // Isolation defaults to the implemented server location (off until enabled).
    expect(parsed.isolation.enabled).toBe(false);
    expect(parsed.isolation.location).toBe('server');
    // Knobs still supported by the runtime remain.
    expect(parsed.vad.prerollMs).toBe(320);
    expect(parsed.turnDetection.interruptionMinDurationMs).toBe(350);
    // New semantic/adaptive/eval knobs stay opt-in with conservative defaults.
    expect(parsed.turnDetection.adaptiveInterruption).toBe(false);
    expect(parsed.turnDetection.evalSamplesEnabled).toBe(false);
    expect(parsed.turnDetection.evalSampleLimit).toBe(200);
    expect(parsed.turnDetection.evalSampleMaxChars).toBe(240);
    // Alkove's own default (full separation); anything less leaks others.
    expect(parsed.isolation.strength).toBe(1);
    // Whispers pass through Focus by default instead of being dropped as noise.
    expect(parsed.isolation.whispers).toBe(true);
    // Quiet isolation bypass defaults are conservative: very low threshold and
    // a trailing hangover before inference is skipped.
    expect(parsed.isolation.quietBypass).toBe(true);
    expect(parsed.isolation.quietBypassThresholdDbfs).toBe(-55);
    expect(parsed.isolation.quietBypassHangoverMs).toBe(400);
    // Foreground dialogue style is a fixed enum with a conversational default.
    expect(parsed.dialogue.style).toBe('conversational');
    for (const style of ['conversational', 'concise', 'warm', 'formal']) {
      expect(voiceSectionSchema.parse({ dialogue: { style } }).dialogue.style).toBe(style);
    }
    expect(voiceSectionSchema.safeParse({ dialogue: { style: 'poetic' } }).success).toBe(false);
    // Voiceprint recognition is opt-in (off by default) with a balanced gate.
    expect(parsed.isolation.voiceprint).toBe(false);
    expect(parsed.isolation.voiceprintVerify).toBe(true);
    expect(parsed.isolation.voiceprintVerifyLevel).toBe('balanced');
  });

  it('accepts an explicit stt finishTimeoutMs and keeps passthrough tuning fields', () => {
    const parsed = voiceSectionSchema.parse({
      stt: {
        provider: 'dashscope',
        model: 'qwen-audio-3.1-asr-flash-streaming',
        finishTimeoutMs: 12000,
        maxSentenceSilence: 900,
      },
    });
    expect(parsed.stt?.finishTimeoutMs).toBe(12000);
    expect(parsed.stt).toMatchObject({ maxSentenceSilence: 900 });
    expect(
      voiceSectionSchema.safeParse({
        stt: { provider: 'dashscope', model: 'm', finishTimeoutMs: 0 },
      }).success,
    ).toBe(false);
    expect(
      voiceSectionSchema.safeParse({
        stt: { provider: 'dashscope', model: 'm', finishTimeoutMs: -5 },
      }).success,
    ).toBe(false);
  });

  it('keeps production tuning values accepted while defaults stay backward compatible', () => {
    const parsed = voiceSectionSchema.parse({
      endpointSilenceMs: 600,
      vad: { location: 'server', endpointSilenceMs: 600 },
      uplinkMode: 'continuous',
      turnDetection: { adaptiveInterruption: true },
      isolation: { enabled: true, location: 'server', provider: 'alkove' },
      latency: { prewarmFillers: true },
      stt: { provider: 'dashscope', model: 'm', finishTimeoutMs: 12000 },
      output: {
        firstClauseMaxChars: 8,
        filler: { firstDelayMs: 400, kinds: { thinking: true } },
      },
    });
    expect(parsed.endpointSilenceMs).toBe(600);
    expect(parsed.vad.endpointSilenceMs).toBe(600);
    expect(parsed.turnDetection.adaptiveInterruption).toBe(true);
    expect(parsed.isolation.enabled).toBe(true);
    expect(parsed.latency.prewarmFillers).toBe(true);
    expect(parsed.output.firstClauseMaxChars).toBe(8);
    expect(parsed.output.filler.firstDelayMs).toBe(400);
    expect(parsed.output.filler.kinds.thinking).toBe(true);

    const defaults = voiceSectionSchema.parse({});
    expect(defaults.turnDetection.adaptiveInterruption).toBe(false);
    expect(defaults.output.firstClauseMaxChars).toBeUndefined();
    expect(defaults.output.filler.firstDelayMs).toBe(500);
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
    expect(voiceSectionSchema.safeParse({ isolation: { quietBypassHangoverMs: -1 } }).success).toBe(
      false,
    );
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

  it('migrates legacy gated uplink without an explicit VAD location to client', () => {
    const implicit = voiceSectionSchema.parse({ uplinkMode: 'gated' });
    expect(implicit.vad.location).toBe('client');
    expect(implicit.uplinkMode).toBe('gated');

    const emptyVad = voiceSectionSchema.parse({ uplinkMode: 'gated', vad: {} });
    expect(emptyVad.vad.location).toBe('client');
  });

  it('strips stale realtimeTimeouts but keeps output.voiceApproval for the route', () => {
    const parsed = voiceSectionSchema.parse({
      realtimeTimeouts: { connectMs: 5000 },
      output: { voiceApproval: true },
    });
    expect(parsed).not.toHaveProperty('realtimeTimeouts');
    expect(parsed.output.voiceApproval).toBe(true);
    expect(voiceSectionSchema.parse({}).output.voiceApproval).toBe(false);
    expect(voiceSectionSchema.safeParse({ output: { voiceApproval: 'yes' } }).success).toBe(false);
  });

  it('rejects client isolation location and unsupported isolation/VAD providers', () => {
    const client = voiceSectionSchema.safeParse({
      isolation: { enabled: true, location: 'client' },
    });
    expect(client.success).toBe(false);
    if (!client.success) {
      expect(client.error.issues[0]?.path).toEqual(['isolation', 'location']);
      expect(client.error.issues.map((issue) => issue.message).join(' ')).toMatch(
        /location "client" is not implemented/,
      );
    }

    const server = voiceSectionSchema.parse({
      isolation: { enabled: true, location: 'server', provider: 'alkove' },
    });
    expect(server.isolation).toMatchObject({ location: 'server', provider: 'alkove' });

    const badIsolation = voiceSectionSchema.safeParse({ isolation: { provider: 'nonce' } });
    expect(badIsolation.success).toBe(false);
    if (!badIsolation.success) {
      expect(badIsolation.error.issues[0]?.path).toEqual(['isolation', 'provider']);
      expect(badIsolation.error.issues[0]?.message).toMatch(/only "alkove" is implemented/);
    }

    const badVad = voiceSectionSchema.safeParse({ vad: { provider: 'ten-vad' } });
    expect(badVad.success).toBe(false);
    if (!badVad.success) {
      expect(badVad.error.issues[0]?.path).toEqual(['vad', 'provider']);
      expect(badVad.error.issues[0]?.message).toMatch(/only "silero" is implemented/);
    }
    expect(voiceSectionSchema.parse({ vad: { provider: 'silero' } }).vad.provider).toBe('silero');
  });

  it('enforces VAD hysteresis/barge-in ordering and the semantic wait budget ceiling', () => {
    const exitAbove = voiceSectionSchema.safeParse({
      vad: { threshold: 0.5, exitThreshold: 0.6 },
    });
    expect(exitAbove.success).toBe(false);
    if (!exitAbove.success) {
      expect(exitAbove.error.issues[0]).toMatchObject({
        path: ['vad', 'exitThreshold'],
      });
      expect(exitAbove.error.issues[0]?.message).toMatch(/exitThreshold.*must be <=/);
    }
    expect(
      voiceSectionSchema.parse({ vad: { threshold: 0.5, exitThreshold: 0.5 } }).vad.exitThreshold,
    ).toBe(0.5);

    const bargeBelow = voiceSectionSchema.safeParse({
      vad: { threshold: 0.5, bargeInThreshold: 0.4 },
    });
    expect(bargeBelow.success).toBe(false);
    if (!bargeBelow.success) {
      expect(bargeBelow.error.issues[0]).toMatchObject({
        path: ['vad', 'bargeInThreshold'],
      });
      expect(bargeBelow.error.issues[0]?.message).toMatch(/bargeInThreshold.*must be >=/);
    }
    expect(
      voiceSectionSchema.parse({ vad: { threshold: 0.5, bargeInThreshold: 0.5 } }).vad
        .bargeInThreshold,
    ).toBe(0.5);

    // maxEndpointSilenceMs must strictly exceed both acoustic endpoint
    // settings (client endpointSilenceMs and vad.endpointSilenceMs).
    for (const candidate of [
      {
        endpointSilenceMs: 700,
        vad: { endpointSilenceMs: 300 },
        turnDetection: { maxEndpointSilenceMs: 700 },
      },
      {
        endpointSilenceMs: 500,
        vad: { endpointSilenceMs: 700 },
        turnDetection: { maxEndpointSilenceMs: 700 },
      },
    ]) {
      const result = voiceSectionSchema.safeParse(candidate);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(['turnDetection', 'maxEndpointSilenceMs']);
        expect(result.error.issues[0]?.message).toMatch(/must be greater than both/);
      }
    }
    const validBudget = voiceSectionSchema.parse({
      endpointSilenceMs: 500,
      vad: { endpointSilenceMs: 300 },
      turnDetection: { maxEndpointSilenceMs: 501 },
    });
    expect(validBudget.turnDetection.maxEndpointSilenceMs).toBe(501);
  });

  it('validates reconnectGraceMs as a non-negative integer', () => {
    expect(voiceSectionSchema.parse({ reconnectGraceMs: 0 }).reconnectGraceMs).toBe(0);
    expect(voiceSectionSchema.parse({ reconnectGraceMs: 15000 }).reconnectGraceMs).toBe(15000);
    expect(() => voiceSectionSchema.parse({ reconnectGraceMs: -1 })).toThrow();
  });

  it('defaults the dialogue section and fills partial overrides', () => {
    const defaults = voiceSectionSchema.parse({});
    expect(defaults.dialogue).toEqual({
      enabled: true,
      modelRef: '',
      style: 'conversational',
      writer: { enabled: true, modelRef: '' },
      microAck: { enabled: true, maxDelayMs: 400 },
      narration: {
        enabled: true,
        minIntervalMs: 5000,
        maxPerTurn: 6,
        requireGrounding: true,
        allowPrediction: false,
      },
      digest: { requireSpoken: true, maxSpeakChars: 400, timeoutMs: 10000 },
    });

    const partial = voiceSectionSchema.parse({
      dialogue: {
        enabled: false,
        modelRef: 'fast/model',
        writer: { modelRef: 'writer/model' },
        microAck: { maxDelayMs: 600 },
        narration: { maxPerTurn: 0, allowPrediction: true },
        digest: { maxSpeakChars: 320 },
      },
    });
    expect(partial.dialogue).toEqual({
      enabled: false,
      modelRef: 'fast/model',
      style: 'conversational',
      writer: { enabled: true, modelRef: 'writer/model' },
      microAck: { enabled: true, maxDelayMs: 600 },
      narration: {
        enabled: true,
        minIntervalMs: 5000,
        maxPerTurn: 0,
        requireGrounding: true,
        allowPrediction: true,
      },
      digest: { requireSpoken: true, maxSpeakChars: 320, timeoutMs: 10000 },
    });

    expect(
      voiceSectionSchema.safeParse({ dialogue: { microAck: { maxDelayMs: 0 } } }).success,
    ).toBe(false);
    expect(
      voiceSectionSchema.safeParse({ dialogue: { narration: { maxPerTurn: -1 } } }).success,
    ).toBe(false);
    expect(
      voiceSectionSchema.safeParse({ dialogue: { digest: { maxSpeakChars: 0 } } }).success,
    ).toBe(false);
  });
});
