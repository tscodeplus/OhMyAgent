/**
 * Alkove Focus target-speaker isolation provider (Apache-2.0).
 *
 * Runs the near-microphone Focus + Cue models on the gateway before VAD/STT.
 * On Termux the bundled WASM engine is used; on desktop an optional native
 * addon may be picked up by the SDK when present. Models are vendored under
 * `assets/voice/alkove/` so production never downloads from Hugging Face.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AudioIsolationProvider,
  AudioIsolationSession,
  AudioIsolationSessionOptions,
  AudioIsolationStats,
} from './types.js';
import type { VoiceLogger } from '../types.js';

const SAMPLE_RATE = 16000;

interface AlkoveModule {
  Alkove: {
    configure(config: { models?: Record<string, Uint8Array> }): void;
    stream(
      source: AsyncIterable<Float32Array>,
      options: { focus?: boolean; cue?: boolean; rate?: number },
    ): AsyncGenerator<{
      audio?: Float32Array;
      speech?: Array<{ start: number; end: number }>;
    }>;
  };
}

interface AlkoveModelAssets {
  dir: string;
  engine: Buffer;
  focus: Buffer;
  cue: Buffer;
  timbre: Buffer;
}

function moduleRoots(): string[] {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return [
      path.resolve(dir, '..', '..', '..', '..'),
      path.resolve(dir, '..', '..', '..'),
      process.cwd(),
    ];
  } catch {
    return [process.cwd()];
  }
}

function resolveAssetsDir(): string {
  const env = process.env.VOICE_ISOLATION_ASSETS_DIR;
  const candidates = [
    env,
    ...moduleRoots().map((root) => path.resolve(root, 'assets', 'voice', 'alkove')),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (fs.existsSync(path.join(dir, 'alkove-focus-1.alk'))) return dir;
    } catch {
      /* try next */
    }
  }
  throw new Error(
    'Alkove isolation models not found under assets/voice/alkove (expected alkove-focus-1.alk, ' +
      'alkove-cue-1.alk, alkove-timbre-1.alk, alkove-engine.wasm)',
  );
}

function loadModelAssets(): AlkoveModelAssets {
  const dir = resolveAssetsDir();
  const read = (name: string): Buffer => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) throw new Error(`Alkove model asset missing: ${file}`);
    return fs.readFileSync(file);
  };
  return {
    dir,
    engine: read('alkove-engine.wasm'),
    focus: read('alkove-focus-1.alk'),
    cue: read('alkove-cue-1.alk'),
    timbre: read('alkove-timbre-1.alk'),
  };
}

let alkoveConfigured: Promise<AlkoveModule> | undefined;

async function loadAlkove(logger?: VoiceLogger): Promise<AlkoveModule> {
  if (!alkoveConfigured) {
    alkoveConfigured = (async () => {
      const imported = (await import('alkove')) as unknown as AlkoveModule;
      const assets = loadModelAssets();
      imported.Alkove.configure({
        models: {
          engine: new Uint8Array(assets.engine),
          focus: new Uint8Array(assets.focus),
          cue: new Uint8Array(assets.cue),
          timbre: new Uint8Array(assets.timbre),
        },
      });
      logger?.info?.('Alkove Focus isolation assets configured', { dir: assets.dir });
      return imported;
    })();
    try {
      const loaded = await alkoveConfigured;
      return loaded;
    } catch (err) {
      alkoveConfigured = undefined;
      throw err;
    }
  }
  return alkoveConfigured;
}

class PcmInputQueue implements AsyncIterable<Float32Array> {
  private readonly queue: Float32Array[] = [];
  private waiter?: (result: IteratorResult<Float32Array>) => void;
  private closed = false;

  push(samples: Float32Array): void {
    if (this.closed || samples.length === 0) return;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter({ value: samples, done: false });
      return;
    }
    this.queue.push(samples);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: undefined as unknown as Float32Array, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Float32Array> {
    return {
      next: (): Promise<IteratorResult<Float32Array>> => {
        const value = this.queue.shift();
        if (value) return Promise.resolve({ value, done: false });
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as Float32Array, done: true });
        }
        return new Promise<IteratorResult<Float32Array>>((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

function pcm16ToFloat32(frame: Buffer): Float32Array {
  const samples = Math.floor(frame.length / 2);
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = frame.readInt16LE(i * 2) / 32768;
  }
  return out;
}

function float32ToPcm16(samples: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return out;
}

class AlkoveIsolationSession implements AudioIsolationSession {
  private readonly input = new PcmInputQueue();
  private readonly consumer: Promise<void>;
  private closed = false;
  private degraded = false;
  private stats = {
    framesIn: 0,
    framesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
  };

  constructor(
    private readonly options: AudioIsolationSessionOptions,
    alkove: AlkoveModule,
  ) {
    this.consumer = this.consume(alkove);
    this.consumer.catch(() => {
      /* consume() logs and flips degraded; avoid unhandled rejection */
    });
  }

  private async consume(alkove: AlkoveModule): Promise<void> {
    try {
      const stream = alkove.Alkove.stream(this.input, {
        focus: true,
        cue: true,
        rate: SAMPLE_RATE,
      });
      for await (const part of stream) {
        if (this.closed && !part.audio?.length) continue;
        const audio = part.audio;
        if (!audio || audio.length === 0) continue;
        const pcm = float32ToPcm16(audio);
        if (pcm.length === 0) continue;
        this.stats.framesOut++;
        this.stats.bytesOut += pcm.length;
        try {
          this.options.onAudio(pcm);
        } catch (err) {
          this.options.logger?.warn?.('Voice isolation onAudio callback failed', err);
        }
      }
    } catch (err) {
      this.degraded = true;
      this.options.logger?.warn?.('Alkove isolation stream failed; falling back to raw PCM', err);
      // Any further input chunks are passed through raw in pushPcm(); buffered
      // audio in this failed stream cannot be recovered.
    }
  }

  pushPcm(frame: Buffer): void {
    if (this.closed) return;
    if (frame.length === 0) return;
    this.stats.framesIn++;
    this.stats.bytesIn += frame.length;
    if (this.degraded) {
      this.options.onAudio(frame);
      return;
    }
    const samples = pcm16ToFloat32(frame);
    if (samples.length === 0) return;
    this.input.push(samples);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.input.close();
    try {
      await this.consumer;
    } catch {
      /* consume already logged */
    }
  }

  getStats(): AudioIsolationStats {
    return {
      provider: 'alkove',
      ...this.stats,
      degraded: this.degraded,
    };
  }
}

export class AlkoveIsolationProvider implements AudioIsolationProvider {
  readonly id = 'alkove';
  private readonly logger?: VoiceLogger;

  constructor(options: { logger?: VoiceLogger } = {}) {
    this.logger = options.logger;
  }

  async prewarm(): Promise<void> {
    await loadAlkove(this.logger);
  }

  async createSession(opts: AudioIsolationSessionOptions): Promise<AudioIsolationSession> {
    const alkove = await loadAlkove(this.logger);
    return new AlkoveIsolationSession(
      { ...opts, ...(this.logger ? { logger: opts.logger ?? this.logger } : {}) },
      alkove,
    );
  }

  async dispose(): Promise<void> {
    /* Configured Alkove module has no process-level dispose; sessions close individually. */
  }
}
