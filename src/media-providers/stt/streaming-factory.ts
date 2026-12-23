// ---------------------------------------------------------------------------
// Streaming STT provider factory / registry
// ---------------------------------------------------------------------------
// `src/voice/` resolves providers by id through this registry and never imports
// a concrete vendor adapter. Add new providers here by id.

import { DashScopeRealtimeSTTProvider } from './adapters/dashscope-realtime.js';
import { QwenRealtimeSTTProvider } from './adapters/qwen-realtime.js';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTProviderConfig,
  StreamingSTTSession,
} from './streaming.js';

type StreamingSTTProviderCreator = (config: StreamingSTTProviderConfig) => StreamingSTTProvider;

const providers = new Map<string, StreamingSTTProviderCreator>([
  ['dashscope', (config) => new DashScopeRealtimeSTTProvider(config)],
  ['qwen', (config) => new QwenRealtimeSTTProvider(config)],
  ['qwen-realtime', (config) => new QwenRealtimeSTTProvider(config)],
  ['mock', () => new MockStreamingSTTProvider()],
]);

export function createStreamingSTTProvider(
  providerId: string,
  config: StreamingSTTProviderConfig,
): StreamingSTTProvider {
  const creator = providers.get(providerId);
  if (!creator) {
    throw new Error(
      `Unknown streaming STT provider "${providerId}". Available: ${listStreamingSTTProviders().join(', ')}`,
    );
  }
  return creator(config);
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
