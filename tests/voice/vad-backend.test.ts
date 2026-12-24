import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createSileroEngine,
  VAD_FRAME_SAMPLES,
  type SileroEngine,
} from '../../src/voice/vad/silero-runner.js';

interface FakeTensor {
  type: string;
  data: Float32Array | BigInt64Array;
  dims: number[];
}

function makeFakeNodeModule(probability = 0.42) {
  let sessionCreateCalls: Array<{ modelPath: string; options: unknown }> = [];
  const run = vi.fn(async (feeds: Record<string, unknown>) => {
    const output: Record<string, { data: unknown }> = {
      output: { data: Float32Array.from([probability]) },
      stateN: { data: Float32Array.from({ length: 256 }, (_, i) => i + 1) },
    };
    // Keep a reference to the feeds so tests can assert tensor shapes/types.
    void feeds;
    return output;
  });
  const release = vi.fn(async () => {});
  const session = { run, release };
  class Tensor implements FakeTensor {
    constructor(
      public type: string,
      public data: Float32Array | BigInt64Array,
      public dims: number[],
    ) {}
  }
  const module = {
    Tensor,
    InferenceSession: {
      create: vi.fn(async (modelPath: string, options?: Record<string, unknown>) => {
        sessionCreateCalls.push({ modelPath, options });
        return session;
      }),
    },
  };
  return {
    module,
    classRef: Tensor,
    session,
    run,
    release,
    get createCalls() {
      return sessionCreateCalls;
    },
    reset() {
      sessionCreateCalls = [];
    },
  };
}

async function runEngine(
  engine: SileroEngine,
  input = new Float32Array(VAD_FRAME_SAMPLES + 64),
): Promise<{ prob: number; state: Float32Array }> {
  const state = new Float32Array(256);
  const prob = await engine.runFrame(input, state, 16000);
  await engine.close();
  return { prob, state };
}

describe('Silero VAD backend selection', () => {
  it('prefers the native addon over optional onnxruntime-node', async () => {
    const addon = {
      createEngine: vi.fn(() => ({ tag: 'engine' })),
      runFrame: vi.fn(() => 0.9),
      destroyEngine: vi.fn(),
    };
    const importOnnxRuntimeNode = vi.fn(async () => {
      throw new Error('onnxruntime-node should not be loaded when the addon works');
    });
    const engine = await createSileroEngine({
      modelPath: 'silero_vad_v6.onnx',
      loaders: {
        loadNativeAddon: () => addon,
        importOnnxRuntimeNode,
      },
    });
    expect(engine.backend).toBe('native');
    expect(addon.createEngine).toHaveBeenCalledWith('silero_vad_v6.onnx');
    expect(importOnnxRuntimeNode).not.toHaveBeenCalled();
    const { prob } = await runEngine(engine);
    expect(prob).toBe(0.9);
    expect(addon.runFrame).toHaveBeenCalledTimes(1);
    expect(addon.destroyEngine).toHaveBeenCalledTimes(1);
  });

  it('uses optional onnxruntime-node when present and no native addon is available', async () => {
    const fake = makeFakeNodeModule(0.42);
    const engine = await createSileroEngine({
      modelPath: 'silero_vad_v6.onnx',
      loaders: {
        loadNativeAddon: () => null,
        importOnnxRuntimeNode: async () => fake.module,
      },
    });
    expect(engine.backend).toBe('native');
    expect(fake.createCalls).toHaveLength(1);
    expect(fake.createCalls[0]).toMatchObject({
      modelPath: 'silero_vad_v6.onnx',
      options: {
        executionProviders: ['cpu'],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        graphOptimizationLevel: 'all',
      },
    });
    const { prob, state } = await runEngine(engine);
    expect(prob).toBeCloseTo(0.42, 6);
    expect(state[0]).toBe(1);
    expect(state[255]).toBe(256);
    expect(fake.release).toHaveBeenCalledTimes(1);

    const feeds = fake.run.mock.calls[0]![0] as Record<string, FakeTensor>;
    expect(feeds.input?.dims).toEqual([1, VAD_FRAME_SAMPLES + 64]);
    expect(feeds.input?.type).toBe('float32');
    expect(feeds.state?.dims).toEqual([2, 1, 128]);
    expect(feeds.state?.type).toBe('float32');
    expect(feeds.sr?.type).toBe('int64');
    expect(feeds.sr?.dims).toEqual([]);
    expect(Array.from(feeds.sr!.data as BigInt64Array)).toEqual([16000n]);
  });

  it('accepts a default-interop onnxruntime-node module shape', async () => {
    const fake = makeFakeNodeModule(0.75);
    const engine = await createSileroEngine({
      modelPath: 'silero_vad_v6.onnx',
      loaders: {
        loadNativeAddon: () => null,
        importOnnxRuntimeNode: async () => ({ default: fake.module }),
      },
    });
    expect(engine.backend).toBe('native');
    const { prob } = await runEngine(engine);
    expect(prob).toBe(0.75);
  });

  it('falls through an addon init failure to onnxruntime-node when present', async () => {
    const fake = makeFakeNodeModule(0.33);
    const warnings: string[] = [];
    const engine = await createSileroEngine({
      modelPath: 'silero_vad_v6.onnx',
      logger: { warn: (message) => warnings.push(message) },
      loaders: {
        loadNativeAddon: () => ({
          createEngine: () => {
            throw new Error('addon init failed');
          },
          runFrame: () => 0,
        }),
        importOnnxRuntimeNode: async () => fake.module,
      },
    });
    expect(engine.backend).toBe('native');
    expect(
      warnings.some((message) => message.includes('native Silero VAD engine init failed')),
    ).toBe(true);
    const { prob } = await runEngine(engine);
    expect(prob).toBeCloseTo(0.33, 6);
  });

  it('falls back to WASM when both native backends are absent or unusable', async () => {
    const modelPath = path.resolve(process.cwd(), 'assets', 'voice', 'silero_vad_v6.onnx');
    const warnings: string[] = [];
    const engine = await createSileroEngine({
      modelPath,
      logger: { warn: (message) => warnings.push(message) },
      loaders: {
        loadNativeAddon: () => null,
        importOnnxRuntimeNode: async () => {
          throw new Error("Cannot find package 'onnxruntime-node'");
        },
      },
    });
    expect(engine.backend).toBe('wasm');
    const state = new Float32Array(256);
    const prob = await engine.runFrame(new Float32Array(VAD_FRAME_SAMPLES + 64), state, 16000);
    expect(prob).toBeGreaterThanOrEqual(0);
    expect(prob).toBeLessThanOrEqual(1);
    await engine.close();
  }, 20_000);

  it('skips both native loaders when WASM is forced', async () => {
    const modelPath = path.resolve(process.cwd(), 'assets', 'voice', 'silero_vad_v6.onnx');
    const loadNativeAddon = vi.fn(() => null);
    const importOnnxRuntimeNode = vi.fn(async () => {
      throw new Error('should not load');
    });
    const engine = await createSileroEngine({
      modelPath,
      forceBackend: 'wasm',
      loaders: { loadNativeAddon, importOnnxRuntimeNode },
    });
    expect(engine.backend).toBe('wasm');
    expect(loadNativeAddon).not.toHaveBeenCalled();
    expect(importOnnxRuntimeNode).not.toHaveBeenCalled();
    await engine.close();
  }, 20_000);

  it('falls back to WASM when onnxruntime-node is present but session init fails', async () => {
    const modelPath = path.resolve(process.cwd(), 'assets', 'voice', 'silero_vad_v6.onnx');
    const warnings: string[] = [];
    const fake = makeFakeNodeModule();
    fake.module.InferenceSession.create.mockRejectedValueOnce(new Error('ep unavailable'));
    const engine = await createSileroEngine({
      modelPath,
      logger: { warn: (message) => warnings.push(message) },
      loaders: {
        loadNativeAddon: () => null,
        importOnnxRuntimeNode: async () => fake.module,
      },
    });
    expect(engine.backend).toBe('wasm');
    expect(
      warnings.some((message) =>
        message.includes('onnxruntime-node Silero VAD engine init failed'),
      ),
    ).toBe(true);
    await engine.close();
  }, 20_000);
});
