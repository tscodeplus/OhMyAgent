// ---------------------------------------------------------------------------
// Streaming STT (Speech-to-Text) provider contract
// ---------------------------------------------------------------------------
// Mirrors the file-based STT provider contract in ./types.ts, but for a live
// PCM stream over a persistent session. `src/voice/` depends only on these
// interfaces and the factory in ./streaming-factory.ts; vendor protocol details
// belong in ./adapters/.

export interface StreamingSTTOptions {
  model: string;
  language?: string;
  sampleRate: number;
  channels: 1;
}

export interface StreamingSTTCallbacks {
  onPartial?(text: string): void;
  onFinal(text: string, meta: { utteranceId: string }): void;
  onError?(err: Error): void;
  onOpen?(): void;
}

export interface StreamingSTTSession {
  /** Push raw PCM16LE audio. Frames are expected to be 50–100 ms. */
  pushPcm(frame: Buffer): void;
  /** Client-side endpoint detected: ask the provider to finalize the utterance. */
  endUtterance(): void;
  /** Discard the current utterance without emitting a final result. */
  cancelUtterance(): void;
  /** Stop the session and release any provider connection/timers. Idempotent. */
  close(): Promise<void>;
}

export interface StreamingSTTProvider {
  id: string;
  open(opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession>;
}

export interface StreamingSTTProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  region?: string;
  language?: string;
  sampleRate?: number;
  [key: string]: unknown;
}
