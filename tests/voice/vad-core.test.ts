import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  createServerVadWorkerClient,
  createSileroEngine,
  EmbeddedVadSession,
  SileroFrameProcessor,
  VadStateMachine,
  VAD_FRAME_BYTES,
  VAD_FRAME_SAMPLES,
  type ServerVadOptions,
  type SileroEngine,
} from '../../src/voice/vad/index.js';
import { RemoteVadSession } from '../../src/voice/vad/worker-client.js';
import type { ServerVadWorkerClientImpl } from '../../src/voice/vad/worker-client.js';
import path from 'node:path';

const options: ServerVadOptions = {
  provider: 'silero',
  model: 'silero_vad_v6.onnx',
  threshold: 0.5,
  exitThreshold: 0.35,
  minSpeechMs: 96,
  endpointSilenceMs: 96,
  prerollMs: 320,
  bargeInThreshold: 0.7,
  bargeInMinSpeechMs: 160,
  maxSpeechMs: 1000,
};

describe('VadStateMachine', () => {
  it('emits one speech.start after minSpeechMs and speech.end after trailing silence', () => {
    const vad = new VadStateMachine(options);
    for (let i = 0; i < 2; i++) expect(vad.process(0.9)).toEqual([]);
    const start = vad.process(0.9);
    expect(start).toHaveLength(1);
    expect(start[0]).toMatchObject({ type: 'speech.start', timeMs: 96, mode: 'normal' });
    // Hysteresis: below exitThreshold starts the silence count; 0.4 keeps speech.
    expect(vad.process(0.4)).toEqual([]);
    expect(vad.process(0.1)).toEqual([]);
    expect(vad.process(0.1)).toEqual([]);
    // 96 ms silence = 3 frames after the last speech frame; the third emits end.
    const end = vad.process(0.1);
    expect(end[0]).toMatchObject({ type: 'speech.end', reason: 'endpoint_silence' });
  });

  it('uses stricter threshold/min duration in bargeIn mode and supports maxSpeechMs', () => {
    const vad = new VadStateMachine({ ...options, maxSpeechMs: 32 });
    vad.setMode('bargeIn');
    // 0.6 passes normal threshold but fails barge-in threshold 0.7.
    for (let i = 0; i < 10; i++) expect(vad.process(0.6)).toEqual([]);
    // 0.75 needs 160 ms (5 frames).
    for (let i = 0; i < 4; i++) expect(vad.process(0.75)).toEqual([]);
    const start = vad.process(0.75);
    expect(start[0]).toMatchObject({ type: 'speech.start', mode: 'bargeIn', timeMs: 480 });
    const end = vad.process(0.75);
    expect(end[0]).toMatchObject({ type: 'speech.end', reason: 'max_speech' });
  });

  it('reset clears speech state and elapsed stream time', () => {
    const vad = new VadStateMachine(options);
    for (let i = 0; i < 3; i++) vad.process(0.9);
    expect(vad.isSpeaking).toBe(true);
    vad.reset();
    expect(vad.isSpeaking).toBe(false);
    expect(vad.process(0.9)).toEqual([]);
    expect(vad.process(0.9)).toEqual([]);
    expect(vad.process(0.9)[0]).toMatchObject({ timeMs: 96 });
  });
});

describe('SileroFrameProcessor framing and context', () => {
  function fakeEngine(probability = 0.8): SileroEngine & { inputs: Float32Array[] } {
    const inputs: Float32Array[] = [];
    return {
      backend: 'wasm',
      inputs,
      async runFrame(input, state) {
        inputs.push(Float32Array.from(input));
        expect(input.length).toBe(VAD_FRAME_SAMPLES + 64);
        expect(state.length).toBe(256);
        return probability;
      },
      async close() {},
    };
  }

  it('re-frames arbitrary PCM chunks into 512-sample frames with 64-sample context prepended', async () => {
    const engine = fakeEngine();
    const processor = new SileroFrameProcessor(engine);
    // 40 ms chunk = 640 samples = 1280 bytes; leaves 128 samples.
    const chunk = Buffer.alloc(VAD_FRAME_BYTES + 128 * 2);
    for (let i = 0; i < chunk.length / 2; i++) chunk.writeInt16LE(i === 0 ? 16384 : 0, i * 2);
    expect(await processor.pushPcm(chunk)).toEqual([0.8]);
    expect(engine.inputs).toHaveLength(1);
    // First 64 context samples start at zero, then the first PCM frame follows.
    expect(engine.inputs[0]![64]).toBeCloseTo(0.5, 2);
    // Next chunk yields enough samples for 1+ frame and carries context from the
    // previous frame's tail (which is silence here).
    const chunk2 = Buffer.alloc(VAD_FRAME_BYTES);
    expect(await processor.pushPcm(chunk2)).toEqual([0.8]);
    const stats = processor.stats();
    expect(stats.frames).toBe(2);
    processor.reset();
    expect(processor.stats().frames).toBe(2);
  });

  it('supports synchronous native inference with the same framing and context as async', async () => {
    const asyncEngine = fakeEngine(0.8);
    const syncInputs: Float32Array[] = [];
    const syncEngine: SileroEngine = {
      backend: 'native',
      async runFrame() {
        throw new Error('async path should not be used');
      },
      runFrameSync(input, state) {
        syncInputs.push(Float32Array.from(input));
        expect(input.length).toBe(VAD_FRAME_SAMPLES + 64);
        expect(state.length).toBe(256);
        return 0.8;
      },
      async close() {},
    };
    const asyncProcessor = new SileroFrameProcessor(asyncEngine);
    const syncProcessor = new SileroFrameProcessor(syncEngine);
    const chunk = Buffer.alloc(VAD_FRAME_BYTES + 128 * 2);
    for (let i = 0; i < chunk.length / 2; i++) chunk.writeInt16LE(i === 0 ? 16384 : 0, i * 2);
    expect(await asyncProcessor.pushPcm(chunk)).toEqual([0.8]);
    expect(syncProcessor.pushPcmSync(chunk)).toEqual([0.8]);
    expect(syncInputs[0]).toEqual(asyncEngine.inputs[0]);

    const chunk2 = Buffer.alloc(VAD_FRAME_BYTES);
    expect(await asyncProcessor.pushPcm(chunk2)).toEqual([0.8]);
    expect(syncProcessor.pushPcmSync(chunk2)).toEqual([0.8]);
    expect(syncProcessor.stats().frames).toBe(asyncProcessor.stats().frames);

    const session = new EmbeddedVadSession(syncEngine, options);
    expect(session.syncInference).toBe(true);
    expect(session.pushPcmSync(Buffer.alloc(VAD_FRAME_BYTES * 2))).toEqual([]);
    expect(session.pushPcmSync(Buffer.alloc(VAD_FRAME_BYTES))).toHaveLength(1);
    expect(session.getStats().frames).toBe(3);
    expect(new EmbeddedVadSession(fakeEngine(0.01), options).syncInference).toBe(false);
  });

  it('reports embedded session stats and silent input yields no transitions', async () => {
    const engine = fakeEngine(0.01);
    const session = new EmbeddedVadSession(engine, options);
    expect(await session.pushPcm(Buffer.alloc(VAD_FRAME_BYTES * 3))).toEqual([]);
    session.setMode('bargeIn');
    session.reset();
    const stats = session.getStats();
    expect(stats.frames).toBe(3);
    expect(stats.backend).toBe('wasm');
  });

  it('closes an embedded session once, releases inference state and leaves the shared engine open', async () => {
    const engine = fakeEngine(0.8);
    const closeSpy = vi.fn(async () => {});
    engine.close = closeSpy;
    const onClose = vi.fn();
    const session = new EmbeddedVadSession(engine, options, onClose);
    expect(await session.pushPcm(Buffer.alloc(VAD_FRAME_BYTES))).toEqual([]);
    expect(engine.inputs).toHaveLength(1);

    session.close();
    session.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith(session);
    expect(session.isClosed).toBe(true);
    expect(closeSpy).not.toHaveBeenCalled();

    // A closed session rejects further work without touching the engine.
    expect(await session.pushPcm(Buffer.alloc(VAD_FRAME_BYTES))).toEqual([]);
    session.setMode('bargeIn');
    session.reset();
    expect(engine.inputs).toHaveLength(1);
  });
});

describe('Silero ONNX engine + worker client', () => {
  const modelPath = path.resolve(process.cwd(), 'assets', 'voice', 'silero_vad_v6.onnx');

  it('loads the tracked v6 model through WASM and runs frames in the shared client', async () => {
    const engine = await createSileroEngine({ modelPath, forceBackend: 'wasm' });
    expect(engine.backend).toBe('wasm');
    const input = new Float32Array(VAD_FRAME_SAMPLES + 64);
    const state = new Float32Array(256);
    const prob = await engine.runFrame(input, state, 16000);
    expect(prob).toBeGreaterThanOrEqual(0);
    expect(prob).toBeLessThanOrEqual(1);
    await engine.close();

    const client = createServerVadWorkerClient({ inProcess: true, forceBackend: 'wasm' });
    const session = await client.createSession({ config: options });
    const transitions = await session.pushPcm(Buffer.alloc(VAD_FRAME_BYTES * 4));
    expect(transitions).toEqual([]);
    const stats = await session.getStats?.();
    expect(stats?.frames).toBeGreaterThanOrEqual(4);
    expect(stats?.backend).toBe('wasm');
    await session.close();
    // A closed session must not keep contributing stats through the client.
    const afterClose = await client.getStats?.();
    expect(afterClose?.frames).toBe(0);
    expect(afterClose?.backend).toBe('wasm');

    // Repeated create/close cycles leave no tracked embedded sessions behind.
    for (let i = 0; i < 3; i++) {
      const next = await client.createSession({ config: options });
      await next.pushPcm(Buffer.alloc(VAD_FRAME_BYTES * 2));
      await next.close();
    }
    expect((await client.getStats?.())?.frames).toBe(0);
    await client.dispose();
  });

  it('closes the embedded fallback session when a remote session closes', async () => {
    const engine: SileroEngine = {
      backend: 'wasm',
      async runFrame() {
        return 0;
      },
      async close() {},
    };
    const onClose = vi.fn();
    const embedded = new EmbeddedVadSession(engine, options, onClose);
    const requestForSession = vi.fn(async () => {
      throw new Error('worker gone');
    });
    const switchToEmbedded = vi.fn(async () => embedded);
    const client = {
      requestForSession,
      switchToEmbedded,
      getStats: async () => ({}),
    } as unknown as ServerVadWorkerClientImpl;
    const remote = new RemoteVadSession(client, 'vad-1', options, 'silero_vad_v6.onnx');

    await remote.pushPcm(Buffer.alloc(VAD_FRAME_BYTES));
    expect(switchToEmbedded).toHaveBeenCalledTimes(1);
    await remote.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith(embedded);
    expect(embedded.isClosed).toBe(true);

    await remote.pushPcm(Buffer.alloc(VAD_FRAME_BYTES));
    expect(requestForSession).toHaveBeenCalledTimes(1);
  });

  it('worker_threads client shares one worker and processes silence', async () => {
    const client = createServerVadWorkerClient({ forceBackend: 'wasm' });
    await client.prewarm?.();
    const session = await client.createSession({ config: options });
    const transitions = await session.pushPcm(Buffer.alloc(VAD_FRAME_BYTES * 4));
    expect(transitions).toEqual([]);
    const stats = await session.getStats?.();
    expect(stats?.backend).toBe('wasm');
    expect(stats?.frames).toBeGreaterThanOrEqual(4);
    await session.close();
    await client.dispose();
  }, 20_000);

  it('prewarm warms the in-process fallback engine when forced in-process', async () => {
    const client = createServerVadWorkerClient({ inProcess: true, forceBackend: 'wasm' });
    await client.prewarm?.();
    // Prewarm must load the in-process engine up front instead of leaving it
    // for the first call.
    const stats = await client.getStats?.();
    expect(stats?.backend).toBe('wasm');
    await client.dispose();
  }, 20_000);

  it('times out stalled non-init requests, keeps a longer init budget, and rejects pending requests on any exit', async () => {
    vi.useFakeTimers();
    const fakeWorker = new EventEmitter() as EventEmitter & {
      postMessage: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
    };
    fakeWorker.postMessage = vi.fn();
    fakeWorker.terminate = vi.fn(async () => {});
    const workerCtor = vi.fn(() => fakeWorker);
    vi.doMock('node:worker_threads', () => ({ Worker: workerCtor }));
    try {
      vi.resetModules();
      const { ServerVadWorkerClientImpl } = await import('../../src/voice/vad/worker-client.js');
      const client = new ServerVadWorkerClientImpl({ forceBackend: 'wasm' });
      const spawnPromise = (
        client as unknown as { spawnWorker(modelPath: string): Promise<void> }
      ).spawnWorker('silero_vad_v6.onnx');
      await Promise.resolve();
      expect(fakeWorker.postMessage).toHaveBeenCalledTimes(1);
      const initRequest = fakeWorker.postMessage.mock.calls[0]![0] as {
        id: number;
        type: string;
      };
      expect(initRequest.type).toBe('init');

      let initSettled = false;
      spawnPromise.then(
        () => {
          initSettled = true;
        },
        () => {
          initSettled = true;
        },
      );
      // Model loading gets the longer init budget, not the inference timeout.
      await vi.advanceTimersByTimeAsync(3_000);
      await Promise.resolve();
      expect(initSettled).toBe(false);
      fakeWorker.emit('message', {
        id: initRequest.id,
        ok: true,
        result: { backend: 'wasm' },
      });
      await spawnPromise;

      // A per-frame inference request is bounded and removes its pending entry.
      const stalled = client.requestForSession('push', {
        callId: 'vad-1',
        pcm: Buffer.alloc(4),
      });
      const stalledRejection = expect(stalled).rejects.toThrow(/timed out after \d+ ms/);
      await vi.advanceTimersByTimeAsync(2_000);
      await stalledRejection;

      // Any worker exit (including code 0) rejects pending work and clears timers.
      const pending = client.requestForSession('push', {
        callId: 'vad-1',
        pcm: Buffer.alloc(4),
      });
      const exitRejection = expect(pending).rejects.toThrow(/exited unexpectedly with code 0/);
      fakeWorker.emit('exit', 0);
      await exitRejection;
      expect(vi.getTimerCount()).toBe(0);
      await client.dispose();
    } finally {
      vi.doUnmock('node:worker_threads');
      vi.useRealTimers();
      vi.resetModules();
    }
  });
});
