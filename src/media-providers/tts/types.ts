// ---------------------------------------------------------------------------
// Streaming TTS (Text-to-Speech) provider contract
// ---------------------------------------------------------------------------
// `TTSProvider.synthesizeStream` accepts an async stream of text chunks (clause
// splitter output) and returns a stream of PCM16LE audio frames plus a cancel
// handle for barge-in. `src/voice/` must not import concrete adapters.

export interface TTSStreamOptions {
  voice?: string;
  sampleRate: number;
  channels: 1;
  format: 'pcm_s16le';
}

export interface TTSStream {
  /** PCM audio frames at the requested sample rate (16-bit signed LE, mono). */
  chunks: AsyncIterable<Buffer>;
  /** Immediately abort synthesis and close any provider connection. */
  cancel(): void;
}

export interface TTSProvider {
  id: string;
  synthesizeStream(text: AsyncIterable<string>, opts: TTSStreamOptions): Promise<TTSStream>;
}

export interface TTSProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  region?: string;
  voice?: string;
  sampleRate?: number;
  [key: string]: unknown;
}
