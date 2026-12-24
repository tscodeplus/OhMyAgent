// ---------------------------------------------------------------------------
// Streaming STT provider factory / registry
// ---------------------------------------------------------------------------
// `src/voice/` resolves providers by id through this registry and never imports
// a concrete vendor adapter. Add new providers here by id.

import {
  DashScopeRealtimeSTTProvider,
  validateDashScopeRealtimeSTTConfig,
} from './adapters/dashscope-realtime.js';
import {
  QwenRealtimeSTTProvider,
  validateQwenRealtimeSTTConfig,
} from './adapters/qwen-realtime.js';
import { SherpaLocalSTTProvider, validateSherpaLocalSTTConfig } from './adapters/sherpa-local.js';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTProviderConfig,
  StreamingSTTSession,
} from './streaming.js';

interface StreamingSTTProviderRegistration {
  create(config: StreamingSTTProviderConfig): StreamingSTTProvider;
  /** Eager config check so a misconfigured provider fails at call open. */
  validate(config: StreamingSTTProviderConfig): void;
}

const providers = new Map<string, StreamingSTTProviderRegistration>([
  [
    'dashscope',
    {
      create: (config) => new DashScopeRealtimeSTTProvider(config),
      validate: validateDashScopeRealtimeSTTConfig,
    },
  ],
  [
    'qwen',
    {
      create: (config) => new QwenRealtimeSTTProvider(config),
      validate: validateQwenRealtimeSTTConfig,
    },
  ],
  [
    'qwen-realtime',
    {
      create: (config) => new QwenRealtimeSTTProvider(config),
      validate: validateQwenRealtimeSTTConfig,
    },
  ],
  [
    'sherpa-local',
    {
      create: (config) => new SherpaLocalSTTProvider(config),
      validate: validateSherpaLocalSTTConfig,
    },
  ],
  ['mock', { create: () => new MockStreamingSTTProvider(), validate: () => undefined }],
]);

function getRegistration(providerId: string): StreamingSTTProviderRegistration {
  const registration = providers.get(providerId);
  if (!registration) {
    throw new Error(
      `Unknown streaming STT provider "${providerId}". Available: ${listStreamingSTTProviders().join(', ')}`,
    );
  }
  return registration;
}

export function createStreamingSTTProvider(
  providerId: string,
  config: StreamingSTTProviderConfig,
): StreamingSTTProvider {
  return getRegistration(providerId).create(config);
}

/** Validate provider credentials/model/endpoint eagerly without opening a connection. */
export function validateStreamingSTTConfig(
  providerId: string,
  config: StreamingSTTProviderConfig,
): void {
  getRegistration(providerId).validate(config);
}

export function listStreamingSTTProviders(): string[] {
  return [...providers.keys()];
}

// ---------------------------------------------------------------------------
// Mock provider for local dev/tests
// ---------------------------------------------------------------------------

/**
 * Deterministic in-process STT implementation. Each `endUtterance()` emits a
 * partial followed by a final transcript; PCM frames are ignored. Useful for
 * exercising the voice pipeline without vendor credentials or network access.
 */
class MockStreamingSTTProvider implements StreamingSTTProvider {
  readonly id = 'mock';

  async open(_opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession> {
    cb.onOpen?.();
    return new MockStreamingSTTSession(cb);
  }
}

class MockStreamingSTTSession implements StreamingSTTSession {
  private closed = false;
  private utteranceCounter = 0;

  constructor(private readonly callbacks: StreamingSTTCallbacks) {}

  pushPcm(_frame: Buffer): void {
    // Mock STT has no audio decoder; the final transcript is emitted on endpoint.
  }

  endUtterance(): void {
    if (this.closed) return;
    const utteranceId = String(++this.utteranceCounter);
    this.callbacks.onPartial?.('mock partial');
    this.callbacks.onFinal('mock transcript', { utteranceId });
  }

  cancelUtterance(): void {
    // Nothing buffered to discard.
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}
