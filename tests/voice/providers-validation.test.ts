// ---------------------------------------------------------------------------
// Eager provider config validation at voice call open
// ---------------------------------------------------------------------------
// A misconfigured STT/TTS provider must fail `VoiceService.openCall()` before
// the call is accepted, rather than at the first connect/synthesize after
// `ready`. Invalid fallback configs are logged and skipped so the primary
// provider still works.

import { describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { VoiceService, VoiceServiceError } from '../../src/voice/service.js';
import { validateStreamingSTTConfig } from '../../src/media-providers/stt/streaming-factory.js';
import { validateTTSConfig } from '../../src/media-providers/tts/factory.js';

const turnRunner = {
  startTurn: vi.fn(),
  steer: vi.fn(() => true),
  abort: vi.fn(async () => undefined),
  isTurnActive: vi.fn(() => false),
  resolveUserQuestion: vi.fn(() => true),
};

function makeWs() {
  return {
    send: vi.fn(),
    close: vi.fn(),
    bufferedAmount: 0,
  };
}

function makeLogger() {
  const warnings: string[] = [];
  const logger = {
    warn: vi.fn((...args: unknown[]) => {
      for (const arg of args) {
        if (typeof arg === 'string') warnings.push(arg);
      }
    }),
  } as unknown as Logger;
  return { logger, warnings };
}

function makeService(voice: unknown, logger?: Logger) {
  return new VoiceService({
    getConfig: () => ({ voice }) as any,
    logger: logger ?? makeLogger().logger,
    turnRunner,
  });
}

function openCallError(voice: unknown): VoiceServiceError {
  const service = makeService(voice);
  try {
    service.openCall(makeWs(), { projectId: 'p', sessionId: 's' });
  } catch (err) {
    if (err instanceof VoiceServiceError) return err;
    throw err;
  }
  throw new Error('Expected openCall to throw');
}

describe('VoiceService eager provider config validation', () => {
  it('rejects an invalid primary TTS config at openCall with provider_unavailable', async () => {
    const missingKey = openCallError(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'mock', model: 'm' },
        tts: { provider: 'qwen', model: 'qwen3-tts-flash-realtime', voice: 'Cherry' },
      }),
    );
    expect(missingKey.code).toBe('provider_unavailable');
    expect(missingKey.message).toMatch(/Voice TTS provider 'qwen'.*apiKey/);

    const missingModel = openCallError(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'mock', model: 'm' },
        tts: { provider: 'qwen', apiKey: 'k', voice: 'Cherry' },
      }),
    );
    expect(missingModel.code).toBe('provider_unavailable');
    expect(missingModel.message).toMatch(/Voice TTS provider 'qwen'.*model/);

    // Qwen TTS voice is optional in config because call.start may override it;
    // openCall must not reject a valid provider config solely for missing voice.
    const missingVoiceService = makeService(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'mock', model: 'm' },
        tts: { provider: 'qwen', apiKey: 'k', model: 'qwen3-tts-flash-realtime' },
      }),
    );
    const missingVoiceHandle = missingVoiceService.openCall(makeWs(), {
      projectId: 'p',
      sessionId: 's',
    });
    expect(missingVoiceService.activeCallCount).toBe(1);
    await missingVoiceHandle.dispose('test_end');

    const dashscopeNoKey = openCallError(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'mock', model: 'm' },
        tts: { provider: 'dashscope', model: 'cosyvoice-v2' },
      }),
    );
    expect(dashscopeNoKey.code).toBe('provider_unavailable');
    expect(dashscopeNoKey.message).toMatch(/Voice TTS provider 'dashscope'.*apiKey/);

    const badRegion = openCallError(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'mock', model: 'm' },
        tts: { provider: 'dashscope', apiKey: 'k', model: 'cosyvoice-v2', region: 'mars' },
      }),
    );
    expect(badRegion.code).toBe('provider_unavailable');
    expect(badRegion.message).toMatch(/Unsupported DashScope region/);
  });

  it('rejects an invalid primary STT config at openCall with provider_unavailable', () => {
    const qwenNoKey = openCallError(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'qwen', model: 'qwen3-asr-flash-realtime' },
        tts: { provider: 'mock' },
      }),
    );
    expect(qwenNoKey.code).toBe('provider_unavailable');
    expect(qwenNoKey.message).toMatch(/Voice STT provider 'qwen'.*apiKey/);

    const dashscopeNoModel = openCallError(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'dashscope', apiKey: 'k', model: '' },
        tts: { provider: 'mock' },
      }),
    );
    expect(dashscopeNoModel.code).toBe('provider_unavailable');
    expect(dashscopeNoModel.message).toMatch(/Voice STT provider 'dashscope'.*model/);
  });

  it('skips an invalid fallback provider and keeps the primary call open', async () => {
    const { logger, warnings } = makeLogger();
    const service = makeService(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'mock', model: 'm' },
        sttFallback: { provider: 'qwen', model: 'qwen3-asr-flash-realtime' },
        tts: { provider: 'dashscope', apiKey: 'k', model: 'cosyvoice-v2', voice: 'v' },
        ttsFallback: {
          provider: 'qwen',
          apiKey: 'k',
          model: 'qwen3-tts-flash-realtime',
          region: 'mars',
        },
      }),
      logger,
    );
    const handle = service.openCall(makeWs(), { projectId: 'p', sessionId: 's' });
    expect(service.activeCallCount).toBe(1);
    expect(warnings.some((msg) => msg.includes('STT fallback provider unavailable'))).toBe(true);
    expect(warnings.some((msg) => msg.includes('TTS fallback provider unavailable'))).toBe(true);
    await handle.dispose('test_end');
    expect(service.activeCallCount).toBe(0);
  });
});

describe('reusable provider config validators', () => {
  it('validates TTS provider configs without constructing a connection', () => {
    expect(() =>
      validateTTSConfig('qwen', { apiKey: 'k', model: 'm', voice: 'Cherry' }),
    ).not.toThrow();
    expect(() => validateTTSConfig('dashscope', { apiKey: 'k', model: 'm' })).not.toThrow();
    expect(() => validateTTSConfig('mock', {})).not.toThrow();
    // Effective voice is validated per synthesizeStream call (config or call.start).
    expect(() => validateTTSConfig('qwen', { apiKey: 'k', model: 'm' })).not.toThrow();
    expect(() => validateTTSConfig('dashscope', { apiKey: 'k' })).toThrow(/model/);
    expect(() => validateTTSConfig('nope', {})).toThrow(/Unknown TTS provider "nope"/);
  });

  it('validates streaming STT provider configs without constructing a connection', () => {
    expect(() =>
      validateStreamingSTTConfig('qwen', { apiKey: 'k', model: 'qwen3-asr-flash-realtime' }),
    ).not.toThrow();
    expect(() =>
      validateStreamingSTTConfig('dashscope', { apiKey: 'k', model: 'paraformer-realtime-v2' }),
    ).not.toThrow();
    expect(() => validateStreamingSTTConfig('mock', {})).not.toThrow();
    expect(() => validateStreamingSTTConfig('qwen', { apiKey: 'k' })).toThrow(/model/);
    expect(() =>
      validateStreamingSTTConfig('dashscope', { apiKey: 'k', model: 'm', region: 'mars' }),
    ).toThrow(/Unsupported DashScope region/);
    expect(() => validateStreamingSTTConfig('nope', {})).toThrow(
      /Unknown streaming STT provider "nope"/,
    );
  });
});
