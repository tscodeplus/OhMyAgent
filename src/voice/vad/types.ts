/**
 * Provider-neutral server-side VAD contract (Silero v6 via native ONNX Runtime
 * on Termux, optional onnxruntime-node on desktop, onnxruntime-web WASM as the
 * portable fallback).
 */

export type VadLocation = 'server' | 'client';

export interface ServerVadOptions {
  provider: string;
  model: string;
  modelPath?: string;
  threshold: number;
  exitThreshold: number;
  minSpeechMs: number;
  endpointSilenceMs: number;
  prerollMs: number;
  bargeInThreshold: number;
  bargeInMinSpeechMs: number;
  maxSpeechMs: number;
}

export interface VadTransition {
  type: 'speech.start' | 'speech.end';
  /** Stream time in ms (32 ms per Silero frame). */
  timeMs: number;
  probability: number;
  mode: 'normal' | 'bargeIn';
  reason?: string;
}

export interface VadWorkerStats {
  backend: 'native' | 'wasm' | 'unknown';
  frames: number;
  avgInferenceMs: number;
  lastInferenceMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  rssBytes: number;
  workerRssBytes?: number;
  errors: number;
}

export interface ServerVadSession {
  /** True when inference runs on the gateway thread and must yield between chunks. */
  readonly inProcess?: boolean;
  /** True when native inference can run synchronously without a worker/RPC hop. */
  readonly syncInference?: boolean;
  pushPcm(frame: Buffer): Promise<VadTransition[]>;
  /** Optional synchronous native path (Termux addon); avoids async backlog. */
  pushPcmSync?(frame: Buffer): VadTransition[];
  setMode(mode: 'normal' | 'bargeIn'): Promise<void> | void;
  reset(): Promise<void> | void;
  close(): Promise<void> | void;
  getStats?(): Promise<VadWorkerStats> | VadWorkerStats;
}

export interface ServerVadWorkerClient {
  createSession(opts: {
    language?: string;
    config: ServerVadOptions;
    modelPath?: string;
  }): Promise<ServerVadSession>;
  prewarm?(): Promise<void>;
  dispose(): Promise<void>;
  getStats?(): Promise<VadWorkerStats>;
}

export interface VadLogger {
  debug?(message: string, ...args: unknown[]): void;
  info?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
}

export interface ServerVadWorkerOptions {
  modelPath?: string;
  logger?: VadLogger;
  forceBackend?: 'native' | 'wasm';
  /** Tests/dev: skip worker_threads and run the same engine in-process. */
  inProcess?: boolean;
}
