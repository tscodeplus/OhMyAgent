/**
 * Alkove Focus target-speaker isolation provider (Apache-2.0).
 *
 * Runs the near-microphone Focus + Cue models on the gateway before VAD/STT.
 * Only the native N-API addon (`@alkove/node-<platform>-<arch>`) is supported;
 * there is no WASM fallback. Termux builds and stages
 * `@alkove/node-android-arm64` from the upstream Rust source via
 * `scripts/build-alkove-node.mjs`; desktop packages stage the prebuilt package
 * via `scripts/ensure-alkove-native.mjs`. Models are vendored under
 * `assets/voice/alkove/` so production never downloads from Hugging Face.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AudioIsolationDegradeReason,
  AudioIsolationProvider,
  AudioIsolationSession,
  AudioIsolationSessionOptions,
  AudioIsolationStats,
} from './types.js';
import type { VoiceLogger } from '../types.js';
import { adaptVoiceLogger } from '../logging.js';

const SAMPLE_RATE = 16000;
const DEFAULT_FOCUS_STRENGTH = 0.5;
/** Bound the input queue to ~5 s of 16 kHz mono audio so stalled inference cannot grow memory unbounded. */
const MAX_QUEUED_SAMPLES = SAMPLE_RATE * 5;
/**
 * Degrade once model output falls this far behind the input (missing tail is
 * spliced raw in input order). The former 80 ms bound was tighter than the
 * engine's own ~1-frame lookahead plus ordinary scheduler/GC jitter: on any
 * hiccup the whole session degraded to raw passthrough and never isolated
 * again. 320 ms still bounds worst-case latency while absorbing transient
 * spikes (cold start, focus+print verification windows, CPU contention from
 * TTS/ASR on the same device); sustained RTF > 1 still degrades at the bound.
 */
const DEFAULT_MAX_BACKLOG_MS = 320;
const MIN_BACKLOG_MS = 80;
const MAX_BACKLOG_MS = 1000;
/** Bound `close()` when an SDK stream ignores input closure and never settles. */
const CLOSE_TIMEOUT_MS = 1000;
/** Released raw input placeholder once a segment's model output is complete or spliced. */
const EMPTY_PCM = Buffer.alloc(0);
const DEFAULT_QUIET_BYPASS = true;
const DEFAULT_QUIET_BYPASS_THRESHOLD_DBFS = -55;
const DEFAULT_QUIET_BYPASS_HANGOVER_MS = 400;
/**
 * Alkove's streaming pipeline holds a short lookahead tail until the next input
 * or stream end. When bypass starts we replace that small pending tail with the
 * same raw PCM window so audio order/timing is preserved without reopening the
 * model stream; only bypass when the backlog fits inside this small tail.
 */
const MAX_TAIL_SPLICE_SAMPLES = Math.round((SAMPLE_RATE * 80) / 1000);

interface QuietBypassConfig {
  enabled: boolean;
  thresholdDbfs: number;
  thresholdLinear: number;
  hangoverMs: number;
}

interface OutputSegment {
  /** Expected sample count for this input frame. */
  length: number;
  /** Raw input PCM16LE while a pending model tail could still be spliced raw; released once complete. */
  pcm: Buffer;
  /** Output PCM16LE chunks ready for ordered emission. */
  pieces: Buffer[];
  /** Samples assigned by model output or a raw splice. */
  receivedSamples: number;
  /** Samples already passed to onAudio. */
  emittedSamples: number;
  /** No more pieces/raw tail will arrive (degraded tail); drop remaining silence. */
  truncated: boolean;
}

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

interface AlkoveStreamPart {
  audio?: Float32Array;
  speech?: Array<{ start: number; end: number }>;
  diag?: unknown[];
}

interface AlkoveModule {
  Alkove: {
    configure(config: { models?: Record<string, Uint8Array> }): void;
    stream(
      source: AsyncIterable<Float32Array>,
      options: AlkoveStreamOptions,
    ): AsyncGenerator<AlkoveStreamPart>;
  };
  Timbre?: unknown;
  Voiceprint?: unknown;
}

interface AlkoveModelAssets {
  dir: string;
  focus: Buffer;
  cue: Buffer;
  timbre: Buffer;
}

interface AlkoveNativePackage {
  name: string;
  version: string;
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
      'alkove-cue-1.alk, alkove-timbre-1.alk)',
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
    focus: read('alkove-focus-1.alk'),
    cue: read('alkove-cue-1.alk'),
    timbre: read('alkove-timbre-1.alk'),
  };
}

function alkoveNativePackageName(): string {
  let libcSuffix = '';
  if (process.platform === 'linux') {
    const report = process.report?.getReport?.() as
      { header?: { glibcVersionRuntime?: string } } | undefined;
    libcSuffix = report?.header?.glibcVersionRuntime ? '-gnu' : '-musl';
  }
  return `@alkove/node-${process.platform}-${process.arch}${libcSuffix}`;
}

/**
 * Mirror the Alkove SDK's native package lookup. The SDK checks the package
 * version and then requires `@alkove/node-<platform>-<arch>[-gnu|-musl]`;
 * requiring it here both verifies the binary loads and lets the caller report
 * which backend will actually run.
 */
function findAlkoveNativePackage(): AlkoveNativePackage | null {
  try {
    const name = alkoveNativePackageName();
    const rootRequire = createRequire(import.meta.url);
    const entry = rootRequire.resolve('alkove');
    let alkoveDir = path.dirname(entry);
    let alkovePkgPath = path.join(alkoveDir, 'package.json');
    for (let depth = 0; depth < 4 && !fs.existsSync(alkovePkgPath); depth++) {
      alkoveDir = path.dirname(alkoveDir);
      alkovePkgPath = path.join(alkoveDir, 'package.json');
    }
    if (!fs.existsSync(alkovePkgPath)) return null;
    const alkovePkg = JSON.parse(fs.readFileSync(alkovePkgPath, 'utf8')) as {
      name?: string;
      version?: string;
    };
    if (alkovePkg.name !== 'alkove' || !alkovePkg.version) return null;

    const alkoveRequire = createRequire(alkovePkgPath);
    const nativePkgPath = alkoveRequire.resolve(`${name}/package.json`);
    const nativePkg = JSON.parse(fs.readFileSync(nativePkgPath, 'utf8')) as {
      version?: string;
    };
    if (nativePkg.version !== alkovePkg.version) return null;
    alkoveRequire(name);
    return { name, version: nativePkg.version };
  } catch {
    return null;
  }
}

let alkoveConfigured: Promise<AlkoveModule> | undefined;

/**
 * Lazily import `alkove` and configure the vendored model assets. Requires the
 * native addon: no WASM fallback exists. Shared by Focus isolation and Timbre
 * voiceprint enrollment/verify so the assets are configured exactly once.
 */
export async function loadAlkove(logger?: VoiceLogger): Promise<AlkoveModule> {
  logger = adaptVoiceLogger(logger);
  if (!alkoveConfigured) {
    alkoveConfigured = (async () => {
      const imported = (await import('alkove')) as unknown as AlkoveModule;
      const native = findAlkoveNativePackage();
      if (!native) {
        const expected = alkoveNativePackageName();
        throw new Error(
          `Alkove native addon is required but ${expected} could not be loaded on ` +
            `${process.platform}-${process.arch}; there is no WASM fallback. ` +
            'Desktop builds stage it with scripts/ensure-alkove-native.mjs; ' +
            'Termux builds it with scripts/build-alkove-node.mjs.',
        );
      }
      const assets = loadModelAssets();
      imported.Alkove.configure({
        models: {
          focus: new Uint8Array(assets.focus),
          cue: new Uint8Array(assets.cue),
          timbre: new Uint8Array(assets.timbre),
        },
      });
      logger?.info?.('Alkove Focus isolation assets configured', {
        dir: assets.dir,
        backend: 'native',
        nativePackage: native.name,
        nativeVersion: native.version,
      });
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
 * - `options.focus.lowPower` (boolean) -> focus.
 * - `whispers` (session from `voice.isolation.whispers`) -> `focus.whispers`;
 *   nested `options.focus.whispers` wins for backwards compatibility.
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
  else if (typeof session.whispers === 'boolean') focus.whispers = session.whispers;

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

function resolveQuietBypass(options: AudioIsolationSessionOptions): QuietBypassConfig {
  const rawThreshold = finiteNumber(options.quietBypassThresholdDbfs);
  const thresholdDbfs = Math.max(
    -100,
    Math.min(0, rawThreshold ?? DEFAULT_QUIET_BYPASS_THRESHOLD_DBFS),
  );
  const rawHangover = finiteNumber(options.quietBypassHangoverMs);
  return {
    enabled: options.quietBypass ?? DEFAULT_QUIET_BYPASS,
    thresholdDbfs,
    thresholdLinear: 10 ** (thresholdDbfs / 20),
    hangoverMs: Math.max(0, rawHangover ?? DEFAULT_QUIET_BYPASS_HANGOVER_MS),
  };
}

/**
 * A frame is bypass-eligible only when both its RMS and peak stay below the
 * conservative threshold, so a quiet room/noise floor or digital silence is
 * skipped while even quiet speech with a sharper transient still runs through
 * the model.
 */
function isQuietFrame(samples: Float32Array, thresholdLinear: number): boolean {
  if (samples.length === 0) return true;
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i] ?? 0;
    sumSquares += value * value;
    const abs = Math.abs(value);
    if (abs > peak) peak = abs;
  }
  if (peak > thresholdLinear) return false;
  const rms = Math.sqrt(sumSquares / samples.length);
  return rms <= thresholdLinear;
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

function resolveMaxBacklogSamples(options: AudioIsolationSessionOptions): number {
  const raw = finiteNumber(options.backlogMs);
  const ms = Math.max(MIN_BACKLOG_MS, Math.min(MAX_BACKLOG_MS, raw ?? DEFAULT_MAX_BACKLOG_MS));
  return Math.round((SAMPLE_RATE * ms) / 1000);
}

class AlkoveIsolationSession implements AudioIsolationSession {
  /**
   * The SDK stream is recreated when a transient backlog hiccup would
   * otherwise degrade the session to raw passthrough permanently (native
   * cold-start / scheduler jitter measured well above the backlog bound on
   * the first stream after model load). Frames pushed during a restart are
   * emitted raw in order, so only ~1 frame loses isolation.
   */
  private static readonly MAX_STREAM_RESTARTS = 2;
  private queues = new Map<number, PcmInputQueue>();
  private inputEpoch = 0;
  private restartCount = 0;
  private readonly maxBacklogSamples: number;
  private consumer: Promise<void>;
  private readonly alkoveRef: AlkoveModule;
  private readonly quietBypass: QuietBypassConfig;
  /** Ordered frames awaiting emission; model output can arrive asynchronously. */
  private segments: OutputSegment[] = [];
  /** Processed frames whose stream output is still incomplete, in input order. */
  private processedOpenSegments: OutputSegment[] = [];
  /** Model output samples already replaced by a raw splice and to be dropped. */
  private discardOutputSamples = 0;
  private quietRunMs = 0;
  private seenNonQuiet = false;
  private closed = false;
  private degraded = false;
  private whisperActive = false;
  private degradeReason?: AudioIsolationDegradeReason;
  private activeStream?: AsyncGenerator<AlkoveStreamPart>;
  private stats = {
    framesIn: 0,
    framesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
    bypassedFrames: 0,
    bypassedBytes: 0,
  };

  constructor(
    private readonly options: AudioIsolationSessionOptions,
    alkove: AlkoveModule,
  ) {
    this.alkoveRef = alkove;
    this.queues.set(this.inputEpoch, new PcmInputQueue(MAX_QUEUED_SAMPLES));
    this.maxBacklogSamples = resolveMaxBacklogSamples(options);
    this.quietBypass = resolveQuietBypass(options);
    this.consumer = this.consume(alkove, this.inputEpoch);
    this.consumer.catch(() => {
      /* consume() logs and flips degraded; avoid unhandled rejection */
    });
  }

  private get input(): PcmInputQueue {
    return this.queues.get(this.inputEpoch)!;
  }

  private pendingProcessedSamples(): number {
    let total = 0;
    for (const segment of this.processedOpenSegments) {
      total += Math.max(0, segment.length - segment.receivedSamples);
    }
    return total;
  }

  private bufferedSamples(): number {
    let total = 0;
    for (const segment of this.segments) {
      total += Math.max(0, segment.length - segment.emittedSamples);
    }
    return total;
  }

  /**
   * Bound all queued frames (processed output and quiet-bypass input) to the
   * same window before accepting a new frame; degrade to raw passthrough and
   * emit the overflow frame untouched.
   */
  private wouldOverflowBuffer(frameSamples: number): boolean {
    return this.bufferedSamples() + frameSamples > MAX_QUEUED_SAMPLES;
  }

  private degradeOverflowAndEmitRaw(frame: Buffer): void {
    const queuedFrames = this.segments.length;
    const queuedSamples = this.bufferedSamples();
    this.degrade('overflow', {
      queuedFrames,
      queuedSamples,
      maxQueuedSamples: MAX_QUEUED_SAMPLES,
    });
    this.emitRawOrdered(frame);
  }

  private degradeBacklogAndEmitRaw(frame: Buffer, pendingSamples: number): void {
    this.recoverBacklog(frame, pendingSamples);
  }

  private emitPcm(pcm: Buffer): void {
    if (pcm.length === 0) return;
    this.stats.framesOut++;
    this.stats.bytesOut += pcm.length;
    try {
      this.options.onAudio(pcm);
    } catch (err) {
      this.options.logger?.warn?.('Voice isolation onAudio callback failed', err);
    }
  }

  /** Emit ready segments strictly in input order; bypass only waits for earlier model output. */
  private drainSegments(): void {
    while (this.segments.length > 0) {
      const head = this.segments[0]!;
      if (head.pieces.length > 0) {
        const piece = head.pieces.shift()!;
        head.emittedSamples += piece.length / 2;
        this.emitPcm(piece);
        if (head.emittedSamples >= head.length) {
          head.pcm = EMPTY_PCM;
          this.segments.shift();
          continue;
        }
        continue;
      }
      if (head.truncated) {
        head.pcm = EMPTY_PCM;
        this.segments.shift();
        continue;
      }
      break;
    }
  }

  /**
   * Replace the small unreceived model tail with the exact raw input window and
   * remember how many model output samples to drop later. This lets quiet bypass
   * start immediately even though Alkove holds lookahead until its next input.
   */
  private splicePendingTail(): number {
    let spliced = 0;
    for (const segment of this.processedOpenSegments) {
      const missing = Math.max(0, segment.length - segment.receivedSamples);
      if (missing > 0) {
        const startByte = segment.receivedSamples * 2;
        const endByte = Math.min(startByte + missing * 2, segment.pcm.length);
        if (endByte > startByte) {
          segment.pieces.push(segment.pcm.subarray(startByte, endByte));
        }
        segment.receivedSamples += missing;
        spliced += missing;
      }
      segment.pcm = EMPTY_PCM;
    }
    this.processedOpenSegments.length = 0;
    this.discardOutputSamples += spliced;
    return spliced;
  }

  private acceptModelAudio(audio: Float32Array): void {
    let offset = 0;
    if (this.discardOutputSamples > 0) {
      const drop = Math.min(this.discardOutputSamples, audio.length);
      offset += drop;
      this.discardOutputSamples -= drop;
    }
    while (offset < audio.length && this.processedOpenSegments.length > 0) {
      const segment = this.processedOpenSegments[0]!;
      const missing = segment.length - segment.receivedSamples;
      if (missing <= 0) {
        segment.pcm = EMPTY_PCM;
        this.processedOpenSegments.shift();
        continue;
      }
      const take = Math.min(missing, audio.length - offset);
      segment.pieces.push(float32ToPcm16(audio.subarray(offset, offset + take)));
      segment.receivedSamples += take;
      offset += take;
      if (segment.receivedSamples >= segment.length) {
        segment.pcm = EMPTY_PCM;
        this.processedOpenSegments.shift();
      }
    }
    // Extra output after a splice/degrade cannot be placed in order; ignore it
    // rather than emitting late duplicate audio.
    this.drainSegments();
  }

  /** Track Alkove's `speech.whisper` diag so the owner gate can let whispers pass. */
  private trackWhisperDiag(diag: unknown): void {
    if (!Array.isArray(diag)) return;
    for (const evt of diag) {
      if (!isRecord(evt) || evt.code !== 'speech.whisper') continue;
      const data = isRecord(evt.data) ? evt.data : undefined;
      if (data && typeof data.on === 'boolean') this.whisperActive = data.on;
    }
  }

  isWhispering(): boolean {
    return this.whisperActive;
  }

  private async consume(alkove: AlkoveModule, epoch: number): Promise<void> {
    const queue = this.queues.get(epoch)!;
    try {
      const stream = alkove.Alkove.stream(queue, buildAlkoveStreamOptions(this.options));
      if (epoch === this.inputEpoch) this.activeStream = stream;
      for await (const part of stream) {
        if (this.degraded || epoch !== this.inputEpoch) break;
        this.trackWhisperDiag(part.diag);
        const audio = part.audio;
        if (!audio || audio.length === 0) continue;
        this.acceptModelAudio(audio);
      }
    } catch (err) {
      if (!this.degraded && epoch === this.inputEpoch) {
        this.degrade('stream', { error: err });
      }
    }
    // A retired epoch's consumer must not touch the current epoch's state.
    if (epoch !== this.inputEpoch) return;
    this.activeStream = undefined;
    this.drainSegments();
  }

  /**
   * A backlog hiccup: splice the old stream's pending tail raw, emit this
   * frame raw to preserve order, then restart the SDK stream on a fresh
   * queue so later frames are isolated again. Permanent degrade only after
   * `MAX_STREAM_RESTARTS` attempts or once the model is truly too slow.
   */
  private recoverBacklog(frame: Buffer, pendingSamples: number): void {
    this.splicePendingTail();
    this.emitRawOrdered(frame);
    if (this.restartCount >= AlkoveIsolationSession.MAX_STREAM_RESTARTS) {
      this.degrade('backlog', {
        pendingFrames: 0,
        pendingSamples,
        restarts: this.restartCount,
      });
      return;
    }
    this.restartCount++;
    const oldEpoch = this.inputEpoch;
    this.inputEpoch++;
    this.queues.set(this.inputEpoch, new PcmInputQueue(MAX_QUEUED_SAMPLES));
    this.queues.get(oldEpoch)!.close();
    const consumer = this.consume(this.alkoveRef, this.inputEpoch);
    this.consumer = consumer;
    consumer.catch(() => {
      /* consume() logs and flips degraded; avoid unhandled rejection */
    });
    this.options.logger?.warn?.('Alkove isolation backlog; restarting the model stream', {
      pendingSamples,
      restart: this.restartCount,
    });
  }

  private degrade(reason: AudioIsolationDegradeReason, details?: Record<string, unknown>): void {
    if (this.degraded) return;
    this.degraded = true;
    this.degradeReason = reason;
    this.input.discard();
    this.processedOpenSegments.length = 0;
    this.discardOutputSamples = 0;
    // Any processed output already received still drains first; unfilled model
    // tails are dropped like the previous raw-fallback behavior, then queued
    // bypass frames keep their input order.
    for (const segment of this.segments) {
      segment.truncated = true;
      segment.pcm = EMPTY_PCM;
    }
    if (reason === 'stream') {
      this.options.logger?.warn?.(
        'Alkove isolation stream failed; falling back to raw PCM',
        details?.error,
      );
    } else if (reason === 'overflow') {
      this.options.logger?.warn?.(
        'Alkove isolation input queue overflow; falling back to raw PCM',
        details,
      );
    } else if (reason === 'backlog') {
      this.options.logger?.warn?.(
        'Alkove isolation model backlog exceeded; falling back to raw PCM',
        details,
      );
    } else {
      this.options.logger?.warn?.(
        'Alkove isolation close timed out waiting for the stream; forwarding pending raw PCM',
        details,
      );
    }
    this.drainSegments();
  }

  /** Best-effort stop the SDK stream after close timed out. */
  private stopActiveStream(): void {
    const stream = this.activeStream;
    this.activeStream = undefined;
    if (!stream) return;
    try {
      stream.return(undefined).catch((err) => {
        this.options.logger?.warn?.(
          'Alkove isolation stream return failed during close timeout',
          err,
        );
      });
    } catch (err) {
      this.options.logger?.warn?.(
        'Alkove isolation stream return failed during close timeout',
        err,
      );
    }
  }

  private emitRawOrdered(frame: Buffer): void {
    const length = frame.length / 2;
    if (length === 0) {
      if (frame.length > 0) this.emitPcm(frame);
      return;
    }
    this.segments.push({
      length,
      pcm: EMPTY_PCM,
      pieces: [frame],
      receivedSamples: length,
      emittedSamples: 0,
      truncated: false,
    });
    this.drainSegments();
  }

  pushPcm(frame: Buffer): void {
    if (this.closed) return;
    if (frame.length === 0) return;
    this.stats.framesIn++;
    this.stats.bytesIn += frame.length;
    if (this.degraded) {
      this.emitRawOrdered(frame);
      return;
    }
    if (frame.length < 2) return;
    const pendingSamples = this.pendingProcessedSamples();
    if (pendingSamples > this.maxBacklogSamples) {
      this.degradeBacklogAndEmitRaw(frame, pendingSamples);
      return;
    }
    const samples = pcm16ToFloat32(frame);
    if (samples.length === 0) return;

    const quiet = isQuietFrame(samples, this.quietBypass.thresholdLinear);
    let bypass = false;
    if (quiet) {
      const quietBefore = this.quietRunMs;
      this.quietRunMs += (samples.length / SAMPLE_RATE) * 1000;
      // Count only quiet frames already kept on the model toward the hangover, so
      // hangoverMs means that much trailing quiet is processed before skipping.
      const eligible = !this.seenNonQuiet || quietBefore >= this.quietBypass.hangoverMs;
      bypass =
        this.quietBypass.enabled &&
        eligible &&
        this.pendingProcessedSamples() <= MAX_TAIL_SPLICE_SAMPLES;
    } else {
      this.seenNonQuiet = true;
      this.quietRunMs = 0;
    }

    if (bypass) {
      if (this.wouldOverflowBuffer(samples.length)) {
        this.degradeOverflowAndEmitRaw(frame);
        return;
      }
      if (this.pendingProcessedSamples() > 0) this.splicePendingTail();
      this.stats.bypassedFrames++;
      this.stats.bypassedBytes += frame.length;
      this.segments.push({
        length: samples.length,
        pcm: EMPTY_PCM,
        pieces: [frame],
        receivedSamples: samples.length,
        emittedSamples: 0,
        truncated: false,
      });
      this.drainSegments();
      return;
    }

    // The normal model path retains one raw input frame per pending segment too,
    // so its output buffer must obey the same bound as the bypass/input queue.
    if (this.wouldOverflowBuffer(samples.length)) {
      this.degradeOverflowAndEmitRaw(frame);
      return;
    }

    if (!this.input.push(samples)) {
      const queuedFrames = this.input.pendingFrames;
      const queuedSamples = this.input.pendingSamples;
      this.degrade('overflow', {
        queuedFrames,
        queuedSamples,
        maxQueuedSamples: MAX_QUEUED_SAMPLES,
      });
      // The overflow frame and all subsequent frames pass through untouched.
      this.emitRawOrdered(frame);
      return;
    }
    const segment: OutputSegment = {
      length: samples.length,
      pcm: frame,
      pieces: [],
      receivedSamples: 0,
      emittedSamples: 0,
      truncated: false,
    };
    // Push wakes the stream consumer asynchronously, so the segment is tracked
    // before any model output for it can arrive.
    this.segments.push(segment);
    this.processedOpenSegments.push(segment);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.input.close();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), CLOSE_TIMEOUT_MS);
      timeoutHandle.unref?.();
    });
    const settledConsumer = this.consumer.then(
      () => 'settled' as const,
      () => 'settled' as const,
    );
    const outcome = await Promise.race([settledConsumer, timeoutPromise]);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (outcome === 'timeout') {
      this.input.discard();
      this.stopActiveStream();
      const missingSamples = this.pendingProcessedSamples();
      this.splicePendingTail();
      if (this.degraded) {
        this.options.logger?.warn?.(
          'Alkove isolation close timed out waiting for the stream; forwarding pending raw PCM',
          { timeoutMs: CLOSE_TIMEOUT_MS, missingSamples },
        );
      } else {
        this.degrade('close_timeout', {
          timeoutMs: CLOSE_TIMEOUT_MS,
          missingSamples,
          queuedFrames: this.segments.length,
        });
      }
      this.drainSegments();
      return;
    }
    const remaining = this.pendingProcessedSamples();
    if (remaining > 0) {
      this.splicePendingTail();
      this.options.logger?.warn?.(
        'Alkove isolation ended with an unreceived model tail; forwarding raw PCM',
        { missingSamples: remaining },
      );
    }
    this.drainSegments();
  }

  getStats(): AudioIsolationStats {
    return {
      provider: 'alkove',
      ...this.stats,
      degraded: this.degraded,
      ...(this.degradeReason ? { degradeReason: this.degradeReason } : {}),
    };
  }
}

export class AlkoveIsolationProvider implements AudioIsolationProvider {
  readonly id = 'alkove';
  private readonly logger?: VoiceLogger;

  constructor(options: { logger?: VoiceLogger } = {}) {
    this.logger = adaptVoiceLogger(options.logger);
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
