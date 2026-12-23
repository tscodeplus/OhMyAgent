// ---------------------------------------------------------------------------
// Streaming TTS provider factory / registry
// ---------------------------------------------------------------------------
// `src/voice/` resolves providers by id through this registry and never imports
// a concrete vendor adapter. Add new providers here by id.

import { DashScopeCosyVoiceTTSProvider } from './adapters/dashscope-cosyvoice.js';
import { QwenRealtimeTTSProvider } from './adapters/qwen-realtime.js';
import type { TTSProvider, TTSProviderConfig, TTSStream, TTSStreamOptions } from './types.js';

type TTSProviderCreator = (config: TTSProviderConfig) => TTSProvider;

const providers = new Map<string, TTSProviderCreator>([
  ['dashscope', (config) => new DashScopeCosyVoiceTTSProvider(config)],
  ['qwen', (config) => new QwenRealtimeTTSProvider(config)],
  ['qwen-realtime', (config) => new QwenRealtimeTTSProvider(config)],
  ['mock', () => new MockTTSProvider()],
]);

export function createTTSProvider(providerId: string, config: TTSProviderConfig): TTSProvider {
  const creator = providers.get(providerId);
  if (!creator) {
    throw new Error(
      `Unknown TTS provider "${providerId}". Available: ${listTTSProviders().join(', ')}`,
    );
  }
  return creator(config);
}

export function listTTSProviders(): string[] {
  return [...providers.keys()];
}

// ---------------------------------------------------------------------------
// Mock provider for local dev/tests
// ---------------------------------------------------------------------------

/**
 * In-process TTS implementation that emits a short 20 ms silent PCM16LE frame
 * per non-empty text chunk (or one frame for empty input). Useful for local
 * playback plumbing and tests without vendor credentials or network access.
 */
class MockTTSProvider implements TTSProvider {
  readonly id = 'mock';

  synthesizeStream(text: AsyncIterable<string>, opts: TTSStreamOptions): Promise<TTSStream> {
    return Promise.resolve(new MockTTSStream(text, opts.sampleRate));
  }
}

class MockTTSStream implements TTSStream {
  private canceled = false;
  readonly chunks: AsyncIterable<Buffer>;

  constructor(text: AsyncIterable<string>, sampleRate: number) {
    const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 24_000;
    // 20 ms of mono PCM16 silence: sampleRate * 0.02 samples * 2 bytes.
    const silenceBytes = Math.max(2, Math.floor(rate * 0.02) * 2);
    const isCanceled = (): boolean => this.canceled;

    this.chunks = {
      [Symbol.asyncIterator]: () => {
        const iterator = text[Symbol.asyncIterator]();
        return (async function* (): AsyncGenerator<Buffer> {
          let yielded = false;
          try {
            while (!isCanceled()) {
              const result = await iterator.next();
              if (result.done) break;
              if (isCanceled()) return;
              const value = result.value;
              if (typeof value === 'string' && value.length > 0) {
                yield Buffer.alloc(silenceBytes, 0);
                yielded = true;
              }
            }
            if (isCanceled()) return;
            if (!yielded) yield Buffer.alloc(silenceBytes, 0);
          } finally {
            if (isCanceled() && typeof iterator.return === 'function') {
              try {
                await iterator.return();
              } catch {
                // Source iterator cleanup is best-effort after cancel.
              }
            }
          }
        })();
      },
    };
  }

  cancel(): void {
    this.canceled = true;
  }
}
