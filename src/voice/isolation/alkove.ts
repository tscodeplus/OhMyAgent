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
const DEFAULT_FOCUS_STRENGTH = 0.5;
/** Bound the input queue to ~5 s of 16 kHz mono audio so stalled inference cannot grow memory unbounded. */
const MAX_QUEUED_SAMPLES = SAMPLE_RATE * 5;

interface AlkoveFocusConfig {
  voiceprint?: unknown;
  strength?: number;
  lowPower?: boolean;
  whispers?: boolean;
}

interface AlkoveCueConfig {
  confidence?: number;
  exitConfidence?: number;
  startSecs?: number;
  stopSecs?: number;
}

interface AlkoveStreamOptions {
  focus?: boolean | AlkoveFocusConfig;
  cue?: boolean | AlkoveCueConfig;
  normalize?: boolean;
  rate?: number;
}

interface AlkoveModule {
  Alkove: {
    configure(config: { models?: Record<string, Uint8Array> }): void;
    stream(
      source: AsyncIterable<Float32Array>,
      options: AlkoveStreamOptions,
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
  private queuedSamples = 0;
  private waiter?: (result: IteratorResult<Float32Array>) => void;
  private closed = false;

  constructor(private readonly maxQueuedSamples: number) {}

  get pendingFrames(): number {
    return this.queue.length;
  }

  get pendingSamples(): number {
    return this.queuedSamples;
  }

  /** Returns false when accepting the frame would exceed the queue bound. */
  push(samples: Float32Array): boolean {
    if (this.closed || samples.length === 0) return true;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter({ value: samples, done: false });
      return true;
    }
    if (this.maxQueuedSamples > 0 && this.queuedSamples + samples.length > this.maxQueuedSamples) {
      return false;
    }
    this.queue.push(samples);
    this.queuedSamples += samples.length;
    return true;
  }

  /** Drop buffered frames and close the stream (used when degrading). */
  discard(): void {
    this.queue.length = 0;
    this.queuedSamples = 0;
    this.close();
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
        if (value) {
          this.queuedSamples = Math.max(0, this.queuedSamples - value.length);
          return Promise.resolve({ value, done: false });
        }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampStrength(value: unknown): number | undefined {
  const n = finiteNumber(value);
  if (n === undefined) return undefined;
  return Math.max(0, Math.min(1, n));
}

/**
 * Map session options onto Alkove's `stream` ProcessOptions.
 *
 * Passthrough mapping (`options` is generic config data):
 * - `strength` (session) -> `focus.strength`; falls back to
 *   `options.focus.strength`, then 0.5. Always bounded to 0..1.
 * - `voiceprint` -> `focus.voiceprint` (nested `options.focus.voiceprint` wins,
 *   then top-level `options.voiceprint`, then the session `voiceprint`).
 * - `options.focus.lowPower` / `options.focus.whispers` (booleans) -> focus.
 * - `options.cue`: boolean or partial `{ confidence, exitConfidence, startSecs,
 *   stopSecs }` (numeric fields only); defaults to `true`.
 * - `options.normalize` (boolean) -> normalize.
 * - `rate` is always pinned to the 16 kHz capture format and `focus` is always
 *   enabled as an object; arbitrary/unknown keys are ignored so options cannot
 *   override the rate or disable focus.
 */
function buildAlkoveStreamOptions(session: AudioIsolationSessionOptions): AlkoveStreamOptions {
  const passthrough = isRecord(session.options) ? session.options : {};
  const rawFocus = isRecord(passthrough.focus) ? passthrough.focus : {};
  const strength =
    clampStrength(session.strength) ?? clampStrength(rawFocus.strength) ?? DEFAULT_FOCUS_STRENGTH;
  const focus: AlkoveFocusConfig = { strength };
  const voiceprint = rawFocus.voiceprint ?? passthrough.voiceprint ?? session.voiceprint;
  if (voiceprint !== undefined && voiceprint !== null) focus.voiceprint = voiceprint;
  if (typeof rawFocus.lowPower === 'boolean') focus.lowPower = rawFocus.lowPower;
  if (typeof rawFocus.whispers === 'boolean') focus.whispers = rawFocus.whispers;

  let cue: boolean | AlkoveCueConfig = true;
  if (typeof passthrough.cue === 'boolean') {
    cue = passthrough.cue;
  } else if (isRecord(passthrough.cue)) {
    const cueRecord = passthrough.cue;
    const filtered: AlkoveCueConfig = {};
    const confidence = finiteNumber(cueRecord.confidence);
    if (confidence !== undefined) filtered.confidence = confidence;
    const exitConfidence = finiteNumber(cueRecord.exitConfidence);
    if (exitConfidence !== undefined) filtered.exitConfidence = exitConfidence;
    const startSecs = finiteNumber(cueRecord.startSecs);
    if (startSecs !== undefined) filtered.startSecs = startSecs;
    const stopSecs = finiteNumber(cueRecord.stopSecs);
    if (stopSecs !== undefined) filtered.stopSecs = stopSecs;
    if (Object.keys(filtered).length > 0) cue = filtered;
  }

  const options: AlkoveStreamOptions = {
    focus,
    cue,
    rate: SAMPLE_RATE,
  };
  if (typeof passthrough.normalize === 'boolean') options.normalize = passthrough.normalize;
  return options;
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
  private readonly input = new PcmInputQueue(MAX_QUEUED_SAMPLES);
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
      const stream = alkove.Alkove.stream(this.input, buildAlkoveStreamOptions(this.options));
      for await (const part of stream) {
        // Degraded mode forwards raw frames directly; stop emitting processed
        // audio so the output order stays sane.
        if (this.degraded) break;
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
      const wasDegraded = this.degraded;
      this.degraded = true;
      if (!wasDegraded) {
        // The failed stream will never drain its input queue; drop it and pass
        // subsequent frames through raw.
        this.input.discard();
        this.options.logger?.warn?.('Alkove isolation stream failed; falling back to raw PCM', err);
      }
      // Any further input chunks are passed through raw in pushPcm(); buffered
      // audio in this failed stream cannot be recovered.
    }
  }

  private emitRaw(frame: Buffer): void {
    this.stats.framesOut++;
    this.stats.bytesOut += frame.length;
    try {
      this.options.onAudio(frame);
    } catch (err) {
      this.options.logger?.warn?.('Voice isolation onAudio callback failed', err);
    }
  }

  pushPcm(frame: Buffer): void {
    if (this.closed) return;
    if (frame.length === 0) return;
    this.stats.framesIn++;
    this.stats.bytesIn += frame.length;
    if (this.degraded) {
      this.emitRaw(frame);
      return;
    }
    const samples = pcm16ToFloat32(frame);
    if (samples.length === 0) return;
    if (!this.input.push(samples)) {
      const queuedFrames = this.input.pendingFrames;
      const queuedSamples = this.input.pendingSamples;
      this.input.discard();
      this.degraded = true;
      this.options.logger?.warn?.(
        'Alkove isolation input queue overflow; falling back to raw PCM',
        { queuedFrames, queuedSamples, maxQueuedSamples: MAX_QUEUED_SAMPLES },
      );
      // The overflow frame and all subsequent frames pass through untouched.
      this.emitRaw(frame);
    }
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
