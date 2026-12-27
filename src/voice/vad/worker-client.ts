import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  ServerVadOptions,
  ServerVadSession,
  ServerVadWorkerClient,
  ServerVadWorkerOptions,
  VadLogger,
  VadTransition,
  VadWorkerStats,
} from './types.js';
import { resolveVadModelPath } from './model-path.js';
import { adaptVoiceLogger } from '../logging.js';
import { createSileroEngine, EmbeddedVadSession, type SileroEngine } from './silero-runner.js';

/** Default RPC budget for inference/control requests before falling back in-process. */
const DEFAULT_REQUEST_TIMEOUT_MS = 1_800;
/** Model load (`init`) is slower than per-frame inference; keep a longer budget. */
const INIT_REQUEST_TIMEOUT_MS = 10_000;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** Worker that owns this request so a late exit cannot reject a newer worker's work. */
  worker: Worker;
}

interface VadWorkerLogMessage {
  type: 'log';
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  message: string;
  args?: unknown[];
}

type VadWorkerMessage =
  VadWorkerLogMessage | { id?: number; ok?: boolean; result?: unknown; error?: string };

function requestTimeoutMs(type: string): number {
  return type === 'init' ? INIT_REQUEST_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolveWorkerEntrypoint(): URL {
  // A compiled build ships worker.js next to this file. In tsx dev there is
  // no .js file in src/, so use the tiny loader that imports the TS worker
  // through tsx. Keeping VAD off the gateway's event loop matters: the
  // in-process fallback competes with target-speaker isolation and can fall
  // behind realtime audio during dev calls.
  const compiled = new URL('./worker.js', import.meta.url);
  if (existsSync(fileURLToPath(compiled))) return compiled;
  const devLoader = new URL('./worker-loader.mjs', import.meta.url);
  if (existsSync(fileURLToPath(devLoader))) return devLoader;
  throw new Error(
    `VAD worker script not found next to ${fileURLToPath(import.meta.url)} ` +
      '(expected worker.js or worker-loader.mjs)',
  );
}

function emptyStats(backend: VadWorkerStats['backend'] = 'unknown'): VadWorkerStats {
  return {
    backend,
    frames: 0,
    avgInferenceMs: 0,
    lastInferenceMs: 0,
    cpuUserMs: 0,
    cpuSystemMs: 0,
    rssBytes: 0,
    errors: 0,
  };
}

class ServerVadWorkerClientImpl implements ServerVadWorkerClient {
  private worker?: Worker;
  private pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private sessionSeq = 0;
  private initPromise?: Promise<void>;
  private initModelPath?: string;
  private workerDisabled = false;
  private disposed = false;
  private embeddedEngine?: SileroEngine;
  private embeddedEnginePromise?: Promise<SileroEngine>;
  private embeddedEnginePath?: string;
  private embeddedSessions = new Set<EmbeddedVadSession>();
  private readonly logger?: VadLogger;

  constructor(private readonly options: ServerVadWorkerOptions = {}) {
    this.logger = adaptVoiceLogger(options.logger);
  }

  private async spawnWorker(modelPath: string): Promise<void> {
    if (this.disposed) throw new Error('VAD worker client disposed');
    if (this.options.inProcess) throw new Error('VAD worker in-process mode');
    if (this.workerDisabled) throw new Error('VAD worker disabled after a previous failure');
    if (this.worker && this.initPromise && this.initModelPath === modelPath) {
      return this.initPromise;
    }
    if (this.worker) {
      await this.worker.terminate().catch(() => undefined);
      this.worker = undefined;
      this.rejectAllPending(new Error('VAD worker restarted'));
    }
    const worker = new Worker(resolveWorkerEntrypoint());
    this.worker = worker;
    this.initModelPath = modelPath;
    worker.on('message', (msg: VadWorkerMessage) => {
      if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'log') {
        this.forwardWorkerLog(msg as VadWorkerLogMessage);
        return;
      }
      const response = msg as { id?: number; ok?: boolean; result?: unknown; error?: string };
      if (typeof response?.id !== 'number') return;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      clearTimeout(pending.timer);
      if (response.ok) pending.resolve(response.result);
      else pending.reject(new Error(response.error || 'VAD worker error'));
    });
    worker.on('error', (err) => {
      this.logger?.warn?.('Voice VAD worker error', err);
      this.rejectAllPending(err instanceof Error ? err : new Error(String(err)), worker);
      if (this.worker === worker) {
        this.worker = undefined;
        this.initPromise = undefined;
      }
    });
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        this.worker = undefined;
        this.initPromise = undefined;
      }
      // Exit with code 0 still strands every pending RPC forever; always reject.
      this.rejectAllPending(
        new Error(
          code === 0
            ? 'VAD worker exited unexpectedly with code 0'
            : `VAD worker exited with code ${code}`,
        ),
        worker,
      );
    });
    this.initPromise = (async () => {
      await this.request('init', { modelPath });
    })();
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = undefined;
      throw err;
    }
  }

  private forwardWorkerLog(msg: VadWorkerLogMessage): void {
    const logger = this.logger;
    if (!logger) return;
    const method = logger[msg.level];
    if (typeof method !== 'function') return;
    try {
      method.call(logger, msg.message, ...(msg.args ?? []));
    } catch {
      /* Logging faults must not break VAD inference. */
    }
  }

  private request(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('VAD worker is not running'));
    const id = this.nextRequestId++;
    const timeoutMs = requestTimeoutMs(type);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.reject(new Error(`VAD worker request "${type}" timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, worker });
      try {
        worker.postMessage({ id, type, ...payload });
      } catch (err) {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(err: Error, worker?: Worker): void {
    for (const [id, pending] of this.pending) {
      if (worker && pending.worker !== worker) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private async ensureEmbeddedEngine(modelPath: string): Promise<SileroEngine> {
    if (this.embeddedEngine) return this.embeddedEngine;
    if (!this.embeddedEnginePromise || this.embeddedEnginePath !== modelPath) {
      this.embeddedEnginePath = modelPath;
      this.embeddedEnginePromise = createSileroEngine({
        modelPath,
        ...(this.logger ? { logger: this.logger } : {}),
      });
    }
    try {
      const loaded = await this.embeddedEnginePromise;
      this.embeddedEngine = loaded;
      return loaded;
    } catch (err) {
      this.embeddedEnginePromise = undefined;
      throw err;
    }
  }

  private trackEmbeddedSession(engine: SileroEngine, config: ServerVadOptions): EmbeddedVadSession {
    const session = new EmbeddedVadSession(engine, config, (closed) => {
      this.embeddedSessions.delete(closed);
    });
    this.embeddedSessions.add(session);
    return session;
  }

  async createEmbeddedSession(
    config: ServerVadOptions,
    modelPath: string,
  ): Promise<ServerVadSession> {
    const engine = await this.ensureEmbeddedEngine(modelPath);
    return this.trackEmbeddedSession(engine, config);
  }

  async createSession(opts: {
    language?: string;
    config: ServerVadOptions;
    modelPath?: string;
  }): Promise<ServerVadSession> {
    if (this.disposed) throw new Error('VAD worker client disposed');
    const modelPath = resolveVadModelPath(
      opts.modelPath ?? opts.config.modelPath ?? this.options.modelPath,
      opts.config.model,
    );
    if (!this.options.inProcess && !this.workerDisabled) {
      try {
        await this.spawnWorker(modelPath);
        const callId = `vad-${++this.sessionSeq}`;
        await this.request('create', { callId, config: opts.config });
        return new RemoteVadSession(this, callId, opts.config, modelPath);
      } catch (err) {
        this.logger?.warn?.('Voice VAD worker failed; using in-process native fallback', {
          error: errorMessage(err),
        });
        this.workerDisabled = true;
        this.initPromise = undefined;
        try {
          await this.worker?.terminate();
        } catch {
          /* already dead */
        }
        this.worker = undefined;
      }
    }
    return this.createEmbeddedSession(opts.config, modelPath);
  }

  async prewarm(): Promise<void> {
    const modelPath = resolveVadModelPath(this.options.modelPath);
    if (this.options.inProcess) {
      await this.ensureEmbeddedEngine(modelPath);
      return;
    }
    try {
      await this.spawnWorker(modelPath);
    } catch (err) {
      this.logger?.warn?.('Voice VAD worker prewarm failed; will fall back in-process', {
        error: errorMessage(err),
      });
      this.workerDisabled = true;
      // Warm the in-process Silero engine at boot too. Without this the first
      // voice call pays the native ONNX model load (often >1s) after the user
      // clicks the call button when the worker cannot start (e.g. bundled
      // runtime without the dev loader).
      try {
        await this.ensureEmbeddedEngine(modelPath);
      } catch (fallbackErr) {
        this.logger?.warn?.('Voice VAD in-process prewarm failed', {
          error: errorMessage(fallbackErr),
        });
      }
    }
  }

  async getStats(): Promise<VadWorkerStats> {
    if (this.worker && this.initPromise) {
      try {
        return (await this.request('stats')) as VadWorkerStats;
      } catch (err) {
        this.logger?.warn?.('Voice VAD worker stats failed', { error: errorMessage(err) });
      }
    }
    if (this.embeddedSessions.size > 0) {
      const sessions = [...this.embeddedSessions];
      const statsList = sessions.map((s) => s.getStats());
      const backend = statsList[0]?.backend ?? 'unknown';
      const frames = statsList.reduce((sum, s) => sum + s.frames, 0);
      const errors = statsList.reduce((sum, s) => sum + s.errors, 0);
      const weighted = statsList.reduce((sum, s) => sum + s.avgInferenceMs * s.frames, 0);
      return {
        backend,
        frames,
        avgInferenceMs: frames > 0 ? weighted / frames : 0,
        lastInferenceMs: statsList[statsList.length - 1]?.lastInferenceMs ?? 0,
        cpuUserMs: statsList[0]?.cpuUserMs ?? 0,
        cpuSystemMs: statsList[0]?.cpuSystemMs ?? 0,
        rssBytes: statsList[0]?.rssBytes ?? 0,
        errors,
      };
    }
    if (this.embeddedEngine) {
      return emptyStats(this.embeddedEngine.backend);
    }
    return emptyStats();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAllPending(new Error('VAD worker disposed'));
    const worker = this.worker;
    this.worker = undefined;
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        /* already terminated */
      }
    }
    for (const session of [...this.embeddedSessions]) session.close();
    this.embeddedSessions.clear();
    const engine = this.embeddedEngine;
    this.embeddedEngine = undefined;
    this.embeddedEnginePromise = undefined;
    if (engine) {
      try {
        await engine.close();
      } catch {
        /* already closed */
      }
    }
  }

  // Used by RemoteVadSession on worker failure.
  async switchToEmbedded(config: ServerVadOptions, modelPath: string): Promise<EmbeddedVadSession> {
    const engine = await this.ensureEmbeddedEngine(modelPath);
    return this.trackEmbeddedSession(engine, config);
  }

  requestForSession(type: string, payload: Record<string, unknown>): Promise<unknown> {
    return this.request(type, payload);
  }

  get isWorkerActive(): boolean {
    return Boolean(this.worker && this.initPromise && !this.workerDisabled);
  }
}

class RemoteVadSession implements ServerVadSession {
  private embedded?: EmbeddedVadSession;
  private switching?: Promise<EmbeddedVadSession>;
  private closed = false;

  constructor(
    private readonly client: ServerVadWorkerClientImpl,
    private readonly callId: string,
    private readonly config: ServerVadOptions,
    private readonly modelPath: string,
  ) {}

  private async fallback(err: unknown): Promise<EmbeddedVadSession> {
    if (this.embedded) return this.embedded;
    if (!this.switching) {
      this.switching = (async () => {
        // Preserve the current detector mode where possible; a crash loses the
        // in-flight utterance's state, which is acceptable for degraded mode.
        const session = await this.client.switchToEmbedded(this.config, this.modelPath);
        if (this.closed) {
          session.close();
          return session;
        }
        this.embedded = session;
        return session;
      })();
    }
    try {
      return await this.switching;
    } finally {
      this.switching = undefined;
      void err;
    }
  }

  get inProcess(): boolean {
    return Boolean(this.embedded);
  }

  async pushPcm(frame: Buffer): Promise<VadTransition[]> {
    if (this.closed) return [];
    if (this.embedded) return this.embedded.pushPcm(frame);
    try {
      const result = (await this.client.requestForSession('push', {
        callId: this.callId,
        pcm: frame,
      })) as { transitions?: VadTransition[] };
      return result.transitions ?? [];
    } catch (err) {
      const fallback = await this.fallback(err);
      return fallback.pushPcm(frame);
    }
  }

  async setMode(mode: 'normal' | 'bargeIn'): Promise<void> {
    if (this.closed) return;
    if (this.embedded) {
      this.embedded.setMode(mode);
      return;
    }
    try {
      await this.client.requestForSession('setMode', { callId: this.callId, mode });
    } catch {
      const fallback = this.embedded ?? (await this.fallback(new Error('setMode failed')));
      fallback.setMode(mode);
    }
  }

  async reset(): Promise<void> {
    if (this.closed) return;
    if (this.embedded) {
      this.embedded.reset();
      return;
    }
    try {
      await this.client.requestForSession('reset', { callId: this.callId });
    } catch {
      const fallback = this.embedded ?? (await this.fallback(new Error('reset failed')));
      fallback.reset();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.embedded) {
      this.embedded.close();
      this.embedded = undefined;
      return;
    }
    if (this.switching) {
      try {
        const session = await this.switching;
        session.close();
        if (this.embedded === session) this.embedded = undefined;
      } catch {
        /* fallback creation failed; nothing to close */
      }
      return;
    }
    try {
      await this.client.requestForSession('close', { callId: this.callId });
    } catch {
      /* worker may be gone */
    }
  }

  async getStats(): Promise<VadWorkerStats> {
    return this.client.getStats();
  }
}

export function createServerVadWorkerClient(
  options: ServerVadWorkerOptions = {},
): ServerVadWorkerClient {
  return new ServerVadWorkerClientImpl(options);
}

/** Exported for tests. */
export { ServerVadWorkerClientImpl, RemoteVadSession };
/** Expose path helper for scripts that need to remote-place assets. */
export const vadWorkerModulePath = (): string =>
  path.resolve(fileURLToPath(resolveWorkerEntrypoint()));
