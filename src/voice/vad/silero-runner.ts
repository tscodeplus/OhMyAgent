import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { ServerVadOptions, VadTransition, VadWorkerStats, VadLogger } from './types.js';
import { VadStateMachine } from './detector.js';
import { resolveVadAddonPath } from './model-path.js';

/** Silero v6 at 16 kHz: 32 ms = 512 samples (1024 bytes PCM16LE). */
export const VAD_FRAME_SAMPLES = 512;
export const VAD_FRAME_BYTES = VAD_FRAME_SAMPLES * 2;
export const VAD_FRAME_MS = 32;
const STATE_FLOATS = 2 * 1 * 128;
const CONTEXT_SAMPLES = 64;

export type SileroBackend = 'native' | 'wasm';

export interface SileroEngine {
  readonly backend: SileroBackend;
  runFrame(input: Float32Array, state: Float32Array, sampleRate: number): Promise<number>;
  /** Native addon only: synchronous frame inference (no Promise/microtask hop). */
  runFrameSync?(input: Float32Array, state: Float32Array, sampleRate: number): number;
  close(): Promise<void>;
}

interface NativeAddon {
  createEngine(modelPath: string): unknown;
  runFrame(engine: unknown, input: Float32Array, state: Float32Array, sampleRate: number): number;
  destroyEngine?(engine: unknown): void;
}

interface OnnxNodeModule {
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => unknown;
  InferenceSession: {
    create(
      modelPath: string,
      options?: Record<string, unknown>,
    ): Promise<{
      run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>>;
      release?: () => Promise<void> | void;
    }>;
  };
}

/** Test seam for the optional native runtimes; production uses the defaults below. */
export interface SileroRuntimeLoaders {
  loadNativeAddon?: (logger?: VadLogger) => NativeAddon | null;
  importOnnxRuntimeNode?: () => Promise<unknown>;
}

export interface SileroEngineOptions {
  modelPath: string;
  forceBackend?: 'native' | 'wasm';
  logger?: VadLogger;
  loaders?: SileroRuntimeLoaders;
}

function loadNativeAddon(logger?: VadLogger): NativeAddon | null {
  const addonPath = resolveVadAddonPath();
  if (!addonPath) return null;
  try {
    const require = createRequire(import.meta.url);
    const loaded = require(addonPath) as Partial<NativeAddon>;
    if (typeof loaded.createEngine !== 'function' || typeof loaded.runFrame !== 'function') {
      logger?.warn?.('native Silero VAD addon is missing exports — skipping addon', { addonPath });
      return null;
    }
    return loaded as NativeAddon;
  } catch (err) {
    logger?.warn?.('native Silero VAD addon unavailable — skipping addon', {
      addonPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function importOnnxRuntimeNode(): Promise<unknown> {
  // Non-literal specifier keeps this optional dependency out of tsc resolution
  // and bundler static analysis; it is resolved only when installed at runtime.
  const moduleId = 'onnxruntime-node';
  return import(moduleId);
}

function nodeModuleCandidate(imported: unknown): OnnxNodeModule | undefined {
  const raw = imported as { default?: Record<string, unknown> } & Record<string, unknown>;
  const candidate = raw?.InferenceSession ? raw : raw?.default;
  if (
    !candidate ||
    typeof candidate.Tensor !== 'function' ||
    typeof (candidate.InferenceSession as { create?: unknown } | undefined)?.create !== 'function'
  ) {
    return undefined;
  }
  return candidate as unknown as OnnxNodeModule;
}

async function createOnnxNodeEngine(
  modelPath: string,
  logger?: VadLogger,
  importModule: () => Promise<unknown> = importOnnxRuntimeNode,
): Promise<SileroEngine | null> {
  let ort: OnnxNodeModule;
  try {
    const imported = await importModule();
    const candidate = nodeModuleCandidate(imported);
    if (!candidate) {
      logger?.warn?.('optional onnxruntime-node missing exports — using WASM');
      return null;
    }
    ort = candidate;
  } catch (err) {
    logger?.debug?.('optional onnxruntime-node unavailable — using WASM', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  try {
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
    });
    return {
      backend: 'native',
      async runFrame(input, state, sampleRate) {
        const inputTensor = new ort.Tensor('float32', input, [1, input.length]);
        const stateTensor = new ort.Tensor('float32', state, [2, 1, 128]);
        const srTensor = new ort.Tensor(
          'int64',
          BigInt64Array.from([BigInt(Math.trunc(sampleRate || 16000))]),
          [],
        );
        const output = await session.run({ input: inputTensor, state: stateTensor, sr: srTensor });
        const raw = output.output?.data as unknown;
        const prob = raw && typeof raw === 'object' ? Number((raw as ArrayLike<number>)[0]) : 0;
        const nextState = output.stateN?.data as unknown;
        if (nextState && typeof nextState === 'object') {
          state.set(nextState as unknown as ArrayLike<number>);
        }
        return Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : 0;
      },
      async close() {
        try {
          await session.release?.();
        } catch {
          /* already closed */
        }
      },
    };
  } catch (err) {
    logger?.warn?.('onnxruntime-node Silero VAD engine init failed — using WASM', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function createWasmEngine(modelPath: string): Promise<SileroEngine> {
  const ort = (await import('onnxruntime-web')) as unknown as {
    env?: { wasm?: { numThreads?: number; proxy?: boolean }; logLevel?: string };
    Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => unknown;
    InferenceSession: {
      create(
        model: Uint8Array,
        options?: { executionProviders?: string[] },
      ): Promise<{
        run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>>;
        release?: () => Promise<void> | void;
      }>;
    };
  };
  if (ort.env?.wasm) {
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
  }
  if (ort.env) ort.env.logLevel = 'error';
  const bytes = fs.readFileSync(modelPath);
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
  return {
    backend: 'wasm',
    async runFrame(input, state, sampleRate) {
      // Silero's graph shapes: input [1,512], state [2,1,128], sr scalar.
      const inputTensor = new ort.Tensor('float32', input, [1, input.length]);
      const stateTensor = new ort.Tensor('float32', state, [2, 1, 128]);
      const srTensor = new ort.Tensor(
        'int64',
        BigInt64Array.from([BigInt(Math.trunc(sampleRate || 16000))]),
        [],
      );
      const output = await session.run({ input: inputTensor, state: stateTensor, sr: srTensor });
      const raw = output.output?.data as unknown;
      const prob =
        raw && typeof raw === 'object' && '0' in raw
          ? Number((raw as unknown as ArrayLike<number>)[0])
          : 0;
      const nextState = output.stateN?.data as unknown;
      if (nextState && typeof nextState === 'object') {
        state.set(nextState as unknown as ArrayLike<number>);
      }
      return Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : 0;
    },
    async close() {
      try {
        await session.release?.();
      } catch {
        /* already closed */
      }
    },
  };
}

export async function createSileroEngine(options: SileroEngineOptions): Promise<SileroEngine> {
  const { modelPath, forceBackend, logger, loaders } = options;
  if (forceBackend !== 'wasm') {
    // Termux/native addon stays first-class and is preferred over the optional
    // onnxruntime-node package on every platform.
    const addon = (loaders?.loadNativeAddon ?? loadNativeAddon)(logger);
    if (addon) {
      try {
        const engine = addon.createEngine(modelPath);
        return {
          backend: 'native',
          runFrame(input, state, sampleRate) {
            return Promise.resolve().then(() =>
              addon.runFrame(engine, input, state, Math.trunc(sampleRate || 16000)),
            );
          },
          runFrameSync(input, state, sampleRate) {
            return addon.runFrame(engine, input, state, Math.trunc(sampleRate || 16000));
          },
          async close() {
            try {
              addon.destroyEngine?.(engine);
            } catch {
              /* already destroyed */
            }
          },
        };
      } catch (err) {
        logger?.warn?.('native Silero VAD engine init failed — trying next backend', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const nodeEngine = await createOnnxNodeEngine(
      modelPath,
      logger,
      loaders?.importOnnxRuntimeNode,
    );
    if (nodeEngine) return nodeEngine;
  }
  return createWasmEngine(modelPath);
}

/**
 * Re-frames arbitrary PCM16LE chunks (e.g. 40 ms browser frames) into Silero's
 * 512-sample frames, keeping per-call hidden state and inference telemetry.
 */
export class SileroFrameProcessor {
  private state = new Float32Array(STATE_FLOATS);
  /** Silero v6 takes 64 samples of the previous frame prepended to the 512-sample frame. */
  private context = new Float32Array(CONTEXT_SAMPLES);
  private leftover: Buffer = Buffer.alloc(0);
  private frames = 0;
  private totalInferenceMs = 0;
  private lastInferenceMs = 0;
  private errors = 0;

  constructor(
    private readonly engine: SileroEngine,
    private readonly sampleRate = 16000,
  ) {}

  get backend(): SileroBackend {
    return this.engine.backend;
  }

  async pushPcm(frame: Buffer | Uint8Array): Promise<number[]> {
    const chunk = Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
    if (chunk.length === 0) return [];
    const data = this.leftover.length > 0 ? Buffer.concat([this.leftover, chunk]) : chunk;
    const probabilities: number[] = [];
    let offset = 0;
    try {
      while (data.length - offset >= VAD_FRAME_BYTES) {
        const input = new Float32Array(VAD_FRAME_SAMPLES);
        for (let i = 0; i < VAD_FRAME_SAMPLES; i++) {
          input[i] = data.readInt16LE(offset + i * 2) / 32768;
        }
        const withContext = new Float32Array(CONTEXT_SAMPLES + VAD_FRAME_SAMPLES);
        withContext.set(this.context, 0);
        withContext.set(input, CONTEXT_SAMPLES);
        this.context.set(input.subarray(VAD_FRAME_SAMPLES - CONTEXT_SAMPLES));
        offset += VAD_FRAME_BYTES;
        const started = performance.now();
        const probability = await this.engine.runFrame(withContext, this.state, this.sampleRate);
        const elapsed = performance.now() - started;
        this.frames++;
        this.totalInferenceMs += elapsed;
        this.lastInferenceMs = elapsed;
        probabilities.push(probability);
      }
    } catch (err) {
      this.errors++;
      throw err;
    } finally {
      this.leftover = offset >= data.length ? Buffer.alloc(0) : Buffer.from(data.subarray(offset));
    }
    return probabilities;
  }

  pushPcmSync(frame: Buffer | Uint8Array): number[] {
    const syncRun = this.engine.runFrameSync;
    if (!syncRun) throw new Error('Silero engine does not support synchronous inference');
    const chunk = Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
    if (chunk.length === 0) return [];
    const data = this.leftover.length > 0 ? Buffer.concat([this.leftover, chunk]) : chunk;
    const probabilities: number[] = [];
    let offset = 0;
    try {
      while (data.length - offset >= VAD_FRAME_BYTES) {
        const input = new Float32Array(VAD_FRAME_SAMPLES);
        for (let i = 0; i < VAD_FRAME_SAMPLES; i++) {
          input[i] = data.readInt16LE(offset + i * 2) / 32768;
        }
        const withContext = new Float32Array(CONTEXT_SAMPLES + VAD_FRAME_SAMPLES);
        withContext.set(this.context, 0);
        withContext.set(input, CONTEXT_SAMPLES);
        this.context.set(input.subarray(VAD_FRAME_SAMPLES - CONTEXT_SAMPLES));
        offset += VAD_FRAME_BYTES;
        const started = performance.now();
        const probability = syncRun(withContext, this.state, this.sampleRate);
        const elapsed = performance.now() - started;
        this.frames++;
        this.totalInferenceMs += elapsed;
        this.lastInferenceMs = elapsed;
        probabilities.push(probability);
      }
    } catch (err) {
      this.errors++;
      throw err;
    } finally {
      this.leftover = offset >= data.length ? Buffer.alloc(0) : Buffer.from(data.subarray(offset));
    }
    return probabilities;
  }

  reset(): void {
    this.state.fill(0);
    this.context.fill(0);
    this.leftover = Buffer.alloc(0);
  }

  stats(): Pick<
    VadWorkerStats,
    'backend' | 'frames' | 'avgInferenceMs' | 'lastInferenceMs' | 'errors'
  > {
    return {
      backend: this.engine.backend,
      frames: this.frames,
      avgInferenceMs: this.frames > 0 ? this.totalInferenceMs / this.frames : 0,
      lastInferenceMs: this.lastInferenceMs,
      errors: this.errors,
    };
  }

  close(): Promise<void> {
    return this.engine.close();
  }
}

/** In-process session used by embedded fallback and tests. */
export class EmbeddedVadSession {
  readonly inProcess = true;
  readonly syncInference: boolean;
  private readonly processor: SileroFrameProcessor;
  private readonly detector: VadStateMachine;
  private closed = false;

  constructor(
    private readonly engine: SileroEngine,
    private readonly options: ServerVadOptions,
    private readonly onClose?: (session: EmbeddedVadSession) => void,
  ) {
    this.processor = new SileroFrameProcessor(engine);
    this.detector = new VadStateMachine(options);
    this.syncInference = Boolean(engine.runFrameSync);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async pushPcm(frame: Buffer): Promise<VadTransition[]> {
    if (this.closed) return [];
    const probs = await this.processor.pushPcm(frame);
    const transitions: VadTransition[] = [];
    for (const prob of probs) {
      transitions.push(...this.detector.process(prob, VAD_FRAME_MS));
    }
    return transitions;
  }

  pushPcmSync(frame: Buffer): VadTransition[] {
    if (this.closed) return [];
    const probs = this.processor.pushPcmSync(frame);
    const transitions: VadTransition[] = [];
    for (const prob of probs) {
      transitions.push(...this.detector.process(prob, VAD_FRAME_MS));
    }
    return transitions;
  }

  setMode(mode: 'normal' | 'bargeIn'): void {
    if (this.closed) return;
    this.detector.setMode(mode);
  }

  reset(): void {
    if (this.closed) return;
    this.processor.reset();
    this.detector.reset();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // The engine is shared across embedded sessions and owned by the worker
    // client; a session close only releases its own inference/detector state.
    this.processor.reset();
    this.detector.reset();
    this.onClose?.(this);
  }

  getStats(): VadWorkerStats {
    const local = this.processor.stats();
    const cpu = process.cpuUsage();
    const mem = process.memoryUsage();
    return {
      ...local,
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000,
      rssBytes: mem.rss,
    };
  }
}
