/**
 * Two-layer timeout guard for realtime speech-to-speech sessions
 * (OpenAI Realtime, Gemini Live, Doubao realtime, ...).
 *
 * Session layer (outer):
 *  - connect timeout: `startConnecting()` → `markConnected()`
 *  - idle timeout: armed by `markConnected()`, reset by `touchActivity()`
 *  - max session duration: armed by `markConnected()`, never reset by activity
 *
 * Response layer (inner):
 *  - first-response/first-audio timeout: armed by `startResponse(turnId)`,
 *    cleared by `markFirstAudio()`
 *  - entire-response timeout: armed by `startResponse(turnId)`, never reset by
 *    audio chunks, cleared by `endResponse()` / `cancelResponse()`
 *
 * A new `startResponse()` supersedes the previous turn; marks carrying a
 * stale turn id are ignored.
 */

export interface RealtimeTimeoutConfig {
  /** Session connect timeout; omitted uses default, 0 or undefined disables. */
  connectMs?: number;
  /** Session idle timeout after connect; omitted uses default, 0 or undefined disables. */
  idleMs?: number;
  /** Hard maximum session duration after connect; never reset by activity. */
  maxSessionMs?: number;
  /** Time from `startResponse()` until first audio; cleared by `markFirstAudio()`. */
  firstResponseMs?: number;
  /** Time from `startResponse()` until the whole response completes. */
  responseMs?: number;
}

export interface RealtimeTimeoutCallbacks {
  onConnectTimeout?: () => void;
  onSessionIdle?: () => void;
  onSessionMaxDuration?: () => void;
  onFirstResponseTimeout?: (turnId: string) => void;
  onResponseTimeout?: (turnId: string) => void;
}

export interface RealtimeTimeoutOptions extends RealtimeTimeoutConfig, RealtimeTimeoutCallbacks {}

export const DEFAULT_REALTIME_TIMEOUTS: Readonly<Required<RealtimeTimeoutConfig>> = {
  connectMs: 10_000,
  idleMs: 120_000,
  maxSessionMs: 1_800_000,
  firstResponseMs: 8_000,
  responseMs: 30_000,
};

type SessionState = 'idle' | 'connecting' | 'connected' | 'stopped';
type TimeoutHandle = ReturnType<typeof setTimeout>;

/**
 * Resolve a timeout option: omitted keys fall back to defaults; explicit 0,
 * undefined, negative or non-finite values disable the timeout.
 */
function resolveTimeout(options: RealtimeTimeoutOptions, key: keyof RealtimeTimeoutConfig): number {
  if (key in options) {
    const value = options[key];
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
  }
  return DEFAULT_REALTIME_TIMEOUTS[key];
}

function clearTimer(timer: TimeoutHandle | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer);
  return undefined;
}

export class RealtimeTimeoutGuard {
  private readonly timeouts: Required<RealtimeTimeoutConfig>;
  private readonly callbacks: RealtimeTimeoutCallbacks;

  private state: SessionState = 'idle';
  private currentTurnId: string | null = null;
  private connectTimer: TimeoutHandle | undefined = undefined;
  private idleTimer: TimeoutHandle | undefined = undefined;
  private maxSessionTimer: TimeoutHandle | undefined = undefined;
  private firstResponseTimer: TimeoutHandle | undefined = undefined;
  private responseTimer: TimeoutHandle | undefined = undefined;

  constructor(options: RealtimeTimeoutOptions = {}) {
    this.timeouts = {
      connectMs: resolveTimeout(options, 'connectMs'),
      idleMs: resolveTimeout(options, 'idleMs'),
      maxSessionMs: resolveTimeout(options, 'maxSessionMs'),
      firstResponseMs: resolveTimeout(options, 'firstResponseMs'),
      responseMs: resolveTimeout(options, 'responseMs'),
    };
    this.callbacks = {
      onConnectTimeout: options.onConnectTimeout,
      onSessionIdle: options.onSessionIdle,
      onSessionMaxDuration: options.onSessionMaxDuration,
      onFirstResponseTimeout: options.onFirstResponseTimeout,
      onResponseTimeout: options.onResponseTimeout,
    };
  }

  get isConnected(): boolean {
    return this.state === 'connected';
  }

  get activeTurnId(): string | null {
    return this.currentTurnId;
  }

  /** Begin the outer session layer; arms the connect timeout and abandons any previous turn. */
  startConnecting(): void {
    if (this.state === 'stopped') return;
    this.clearSessionTimers();
    this.clearResponseState();
    this.state = 'connecting';
    this.connectTimer = this.schedule(this.timeouts.connectMs, () => {
      this.connectTimer = undefined;
      if (this.state !== 'connecting') return;
      this.state = 'idle';
      this.callbacks.onConnectTimeout?.();
    });
  }

  /** WebSocket open / provider session ready: clears connect timeout, arms idle and max session timers. */
  markConnected(): void {
    if (this.state === 'stopped' || this.state === 'connected') return;
    this.clearConnectTimer();
    this.state = 'connected';
    this.armIdleTimer();
    this.maxSessionTimer = this.schedule(this.timeouts.maxSessionMs, () => {
      this.maxSessionTimer = undefined;
      if (this.state !== 'connected') return;
      this.clearSessionTimers();
      this.state = 'idle';
      this.clearResponseState();
      this.callbacks.onSessionMaxDuration?.();
    });
  }

  /** User audio / event / activity resets the idle timer. No-op while not connected. */
  touchActivity(): void {
    if (this.state !== 'connected') return;
    this.armIdleTimer();
  }

  /** Begin an inner response/turn layer; supersedes any previous response timers. */
  startResponse(turnId: string): void {
    if (this.state === 'stopped') return;
    this.clearResponseTimers();
    this.currentTurnId = turnId;
    this.firstResponseTimer = this.schedule(this.timeouts.firstResponseMs, () => {
      this.firstResponseTimer = undefined;
      if (this.currentTurnId !== turnId) return;
      this.callbacks.onFirstResponseTimeout?.(turnId);
    });
    this.responseTimer = this.schedule(this.timeouts.responseMs, () => {
      this.responseTimer = undefined;
      if (this.currentTurnId !== turnId) return;
      this.clearResponseTimers();
      this.currentTurnId = null;
      this.callbacks.onResponseTimeout?.(turnId);
    });
  }

  /** First audio for the active response arrived; clears the first-response timer. */
  markFirstAudio(turnId?: string): void {
    if (this.state === 'stopped' || this.currentTurnId === null) return;
    if (turnId !== undefined && turnId !== this.currentTurnId) return;
    this.clearFirstResponseTimer();
  }

  /** Response finished normally; clears response timers. Stale turn ids are ignored. */
  endResponse(turnId?: string): void {
    this.finishResponse(turnId);
  }

  /** Response aborted/cancelled; clears response timers. Stale turn ids are ignored. */
  cancelResponse(turnId?: string): void {
    this.finishResponse(turnId);
  }

  /** Stops the guard: clears all timers and guarantees no callbacks fire afterwards. */
  stop(): void {
    this.clearSessionTimers();
    this.clearResponseTimers();
    this.currentTurnId = null;
    this.state = 'stopped';
  }

  /** Alias of `stop()`. */
  dispose(): void {
    this.stop();
  }

  private finishResponse(turnId?: string): void {
    if (this.state === 'stopped' || this.currentTurnId === null) return;
    if (turnId !== undefined && turnId !== this.currentTurnId) return;
    this.clearResponseTimers();
    this.currentTurnId = null;
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = this.schedule(this.timeouts.idleMs, () => {
      this.idleTimer = undefined;
      if (this.state !== 'connected') return;
      this.clearSessionTimers();
      this.state = 'idle';
      this.clearResponseState();
      this.callbacks.onSessionIdle?.();
    });
  }

  private schedule(ms: number, callback: () => void): TimeoutHandle | undefined {
    if (!(ms > 0)) return undefined;
    const timer = setTimeout(callback, ms);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      timer.unref();
    }
    return timer;
  }

  private clearSessionTimers(): void {
    this.connectTimer = clearTimer(this.connectTimer);
    this.idleTimer = clearTimer(this.idleTimer);
    this.maxSessionTimer = clearTimer(this.maxSessionTimer);
  }

  private clearResponseTimers(): void {
    this.firstResponseTimer = clearTimer(this.firstResponseTimer);
    this.responseTimer = clearTimer(this.responseTimer);
  }

  private clearResponseState(): void {
    this.clearResponseTimers();
    this.currentTurnId = null;
  }

  private clearConnectTimer(): void {
    this.connectTimer = clearTimer(this.connectTimer);
  }

  private clearIdleTimer(): void {
    this.idleTimer = clearTimer(this.idleTimer);
  }

  private clearFirstResponseTimer(): void {
    this.firstResponseTimer = clearTimer(this.firstResponseTimer);
  }
}
