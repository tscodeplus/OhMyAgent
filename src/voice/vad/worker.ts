/**
 * Shared worker for server-side Silero VAD.
 *
 * One ONNX Runtime engine/session is loaded once per worker process and shared
 * by every call; each call only owns its own Silero hidden state, PCM leftover
 * buffer and threshold/min-duration state machine.
 */
import { parentPort } from 'node:worker_threads';
import type { ServerVadOptions, VadLogger, VadTransition, VadWorkerStats } from './types.js';
import { VadStateMachine } from './detector.js';
import {
  createSileroEngine,
  SileroFrameProcessor,
  VAD_FRAME_MS,
  type SileroBackend,
  type SileroEngine,
} from './silero-runner.js';

interface WorkerRequest {
  id: number;
  type: string;
  [key: string]: unknown;
}

interface WorkerSession {
  processor: SileroFrameProcessor;
  detector: VadStateMachine;
  config: ServerVadOptions;
}

let engine: SileroEngine | undefined;
let enginePromise: Promise<SileroEngine> | undefined;
let backend: SileroBackend | 'unknown' = 'unknown';
let modelPath: string | undefined;
const sessions = new Map<string, WorkerSession>();
let totalFrames = 0;
let totalInferenceMs = 0;
let lastInferenceMs = 0;
let errors = 0;

if (!parentPort) {
  throw new Error('silero-vad worker must be started as a worker_thread');
}
const port = parentPort;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function serializeLogArg(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.parse(JSON.stringify(value)) as unknown;
    } catch {
      return String(value);
    }
  }
  return value;
}

function workerLogger(): VadLogger {
  const emit = (level: string, message: string, args: unknown[]): void => {
    try {
      port.postMessage({
        type: 'log',
        level,
        message,
        args: args.map(serializeLogArg),
      });
    } catch {
      /* Parent may already be gone during shutdown. */
    }
  };
  return {
    trace: (message, ...args) => emit('trace', message, args),
    debug: (message, ...args) => emit('debug', message, args),
    info: (message, ...args) => emit('info', message, args),
    warn: (message, ...args) => emit('warn', message, args),
    error: (message, ...args) => emit('error', message, args),
    fatal: (message, ...args) => emit('fatal', message, args),
  };
}

const vadLogger = workerLogger();

async function ensureEngine(): Promise<SileroEngine> {
  if (engine) return engine;
  if (!enginePromise) {
    enginePromise = (async () => {
      if (!modelPath) throw new Error('Silero VAD worker init missing modelPath');
      const loaded = await createSileroEngine({
        modelPath,
        logger: vadLogger,
      });
      engine = loaded;
      backend = loaded.backend;
      return loaded;
    })();
  }
  try {
    return await enginePromise;
  } catch (err) {
    enginePromise = undefined;
    throw err;
  }
}

function stats(): VadWorkerStats {
  const cpu = process.cpuUsage();
  const mem = process.memoryUsage();
  let currentFrames = 0;
  let currentTotalMs = 0;
  let currentErrors = 0;
  for (const session of sessions.values()) {
    const s = session.processor.stats();
    currentFrames += s.frames;
    currentTotalMs += s.frames * s.avgInferenceMs;
    currentErrors += s.errors;
  }
  const frames = Math.max(totalFrames, currentFrames);
  const totalMs = Math.max(totalInferenceMs, currentTotalMs);
  return {
    backend,
    frames,
    avgInferenceMs: frames > 0 ? totalMs / frames : 0,
    lastInferenceMs,
    cpuUserMs: cpu.user / 1000,
    cpuSystemMs: cpu.system / 1000,
    rssBytes: mem.rss,
    workerRssBytes: mem.rss,
    errors: errors + currentErrors,
  };
}

async function handle(request: WorkerRequest): Promise<unknown> {
  switch (request.type) {
    case 'init': {
      if (typeof request.modelPath === 'string') modelPath = request.modelPath;
      const loaded = await ensureEngine();
      return { backend: loaded.backend };
    }
    case 'prewarm': {
      const loaded = await ensureEngine();
      return { backend: loaded.backend };
    }
    case 'create': {
      const loaded = await ensureEngine();
      const callId = String(request.callId ?? '');
      const config = request.config as ServerVadOptions;
      if (!callId) throw new Error('create requires callId');
      if (!config) throw new Error('create requires config');
      const processor = new SileroFrameProcessor(loaded);
      const detector = new VadStateMachine(config);
      sessions.set(callId, { processor, detector, config });
      return { callId, backend: loaded.backend };
    }
    case 'push': {
      const callId = String(request.callId ?? '');
      const session = sessions.get(callId);
      if (!session) throw new Error(`unknown VAD session: ${callId}`);
      const raw = request.pcm as Uint8Array | Buffer | undefined;
      if (!raw) return { transitions: [] as VadTransition[] };
      const before = session.processor.stats();
      try {
        const probabilities = await session.processor.pushPcm(Buffer.from(raw));
        const after = session.processor.stats();
        const deltaFrames = after.frames - before.frames;
        const deltaMs = after.frames * after.avgInferenceMs - before.frames * before.avgInferenceMs;
        totalFrames += deltaFrames;
        totalInferenceMs += Math.max(0, deltaMs);
        lastInferenceMs = after.lastInferenceMs;
        const transitions: VadTransition[] = [];
        for (const probability of probabilities) {
          transitions.push(...session.detector.process(probability, VAD_FRAME_MS));
        }
        return { transitions };
      } catch (err) {
        errors++;
        throw err;
      }
    }
    case 'setMode': {
      const callId = String(request.callId ?? '');
      const session = sessions.get(callId);
      if (!session) throw new Error(`unknown VAD session: ${callId}`);
      const mode = request.mode === 'bargeIn' ? 'bargeIn' : 'normal';
      session.detector.setMode(mode);
      return { mode };
    }
    case 'reset': {
      const callId = String(request.callId ?? '');
      const session = sessions.get(callId);
      if (session) {
        session.processor.reset();
        session.detector.reset();
      }
      return {};
    }
    case 'close': {
      const callId = String(request.callId ?? '');
      sessions.delete(callId);
      return {};
    }
    case 'stats':
      return stats();
    case 'shutdown': {
      for (const session of sessions.values()) session.processor.close().catch(() => undefined);
      sessions.clear();
      try {
        await engine?.close();
      } catch {
        /* already closed */
      }
      engine = undefined;
      enginePromise = undefined;
      return {};
    }
    default:
      throw new Error(`unknown VAD worker message: ${String(request.type)}`);
  }
}

let chain: Promise<void> = Promise.resolve();
port.on('message', (request: WorkerRequest) => {
  chain = chain.then(async () => {
    try {
      const result = await handle(request);
      port.postMessage({ id: request.id, ok: true, result });
      if (request.type === 'shutdown') {
        port.close();
        setImmediate(() => process.exit(0));
      }
    } catch (err) {
      port.postMessage({ id: request.id, ok: false, error: errorMessage(err) });
    }
  });
});
