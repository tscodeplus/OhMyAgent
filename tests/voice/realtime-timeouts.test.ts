import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REALTIME_TIMEOUTS,
  RealtimeTimeoutGuard,
  type RealtimeTimeoutOptions,
} from '../../src/voice/realtime/timeouts.js';

interface GuardHarness {
  guard: RealtimeTimeoutGuard;
  onConnectTimeout: ReturnType<typeof vi.fn>;
  onSessionIdle: ReturnType<typeof vi.fn>;
  onSessionMaxDuration: ReturnType<typeof vi.fn>;
  onFirstResponseTimeout: ReturnType<typeof vi.fn>;
  onResponseTimeout: ReturnType<typeof vi.fn>;
}

function makeGuard(options: RealtimeTimeoutOptions = {}): GuardHarness {
  const callbacks = {
    onConnectTimeout: vi.fn(),
    onSessionIdle: vi.fn(),
    onSessionMaxDuration: vi.fn(),
    onFirstResponseTimeout: vi.fn(),
    onResponseTimeout: vi.fn(),
  };
  const guard = new RealtimeTimeoutGuard({ ...callbacks, ...options });
  return { guard, ...callbacks };
}

function connect(guard: RealtimeTimeoutGuard): void {
  guard.startConnecting();
  guard.markConnected();
}

describe('RealtimeTimeoutGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses sensible default timeouts', () => {
    expect(DEFAULT_REALTIME_TIMEOUTS).toEqual({
      connectMs: 10_000,
      idleMs: 120_000,
      maxSessionMs: 1_800_000,
      firstResponseMs: 8_000,
      responseMs: 30_000,
    });
  });

  it('fires onConnectTimeout when the connect phase exceeds the default', () => {
    const { guard, onConnectTimeout } = makeGuard();
    guard.startConnecting();

    vi.advanceTimersByTime(9_999);
    expect(onConnectTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onConnectTimeout).toHaveBeenCalledTimes(1);
    expect(guard.isConnected).toBe(false);
    // One-shot: no further callbacks.
    vi.advanceTimersByTime(60_000);
    expect(onConnectTimeout).toHaveBeenCalledTimes(1);
  });

  it('markConnected clears the connect timeout and arms the session layer', () => {
    const { guard, onConnectTimeout, onSessionIdle } = makeGuard();
    guard.startConnecting();
    vi.advanceTimersByTime(5_000);
    guard.markConnected();

    expect(guard.isConnected).toBe(true);
    // Past the original connect deadline.
    vi.advanceTimersByTime(10_000);
    expect(onConnectTimeout).not.toHaveBeenCalled();
    expect(onSessionIdle).not.toHaveBeenCalled();

    // Idle timer was armed at markConnected() even though connect took 5s.
    vi.advanceTimersByTime(120_000 - 10_000 - 1);
    expect(onSessionIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onSessionIdle).toHaveBeenCalledTimes(1);
    expect(guard.isConnected).toBe(false);
  });

  it('fires onSessionIdle after the idle timeout when there is no activity', () => {
    const { guard, onSessionIdle } = makeGuard();
    connect(guard);

    vi.advanceTimersByTime(119_999);
    expect(onSessionIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onSessionIdle).toHaveBeenCalledTimes(1);
    expect(guard.isConnected).toBe(false);
  });

  it('touchActivity resets the idle timer while connected', () => {
    const { guard, onSessionIdle } = makeGuard();
    connect(guard);
    vi.advanceTimersByTime(100_000);
    guard.touchActivity();

    vi.advanceTimersByTime(119_999);
    expect(onSessionIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onSessionIdle).toHaveBeenCalledTimes(1);
  });

  it('does not fire idle while not connected and does not rearm after idle fires', () => {
    const { guard, onConnectTimeout, onSessionIdle } = makeGuard();
    guard.touchActivity();
    vi.advanceTimersByTime(120_000);
    expect(onSessionIdle).not.toHaveBeenCalled();

    guard.startConnecting();
    vi.advanceTimersByTime(5_000);
    guard.touchActivity();
    vi.advanceTimersByTime(5_000);
    expect(onConnectTimeout).toHaveBeenCalledTimes(1);
    expect(onSessionIdle).not.toHaveBeenCalled();

    guard.markConnected();
    vi.advanceTimersByTime(120_000);
    expect(onSessionIdle).toHaveBeenCalledTimes(1);
    guard.touchActivity();
    vi.advanceTimersByTime(120_000);
    expect(onSessionIdle).toHaveBeenCalledTimes(1);
  });

  it('fires onSessionMaxDuration despite continuous activity', () => {
    const { guard, onSessionIdle, onSessionMaxDuration } = makeGuard();
    connect(guard);

    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(60_000);
      guard.touchActivity();
    }

    expect(onSessionIdle).not.toHaveBeenCalled();
    expect(onSessionMaxDuration).toHaveBeenCalledTimes(1);
    expect(guard.isConnected).toBe(false);

    vi.advanceTimersByTime(1_000_000);
    expect(onSessionIdle).not.toHaveBeenCalled();
    expect(onSessionMaxDuration).toHaveBeenCalledTimes(1);
  });

  it('does not reset max session duration on repeated markConnected calls', () => {
    const { guard, onSessionMaxDuration } = makeGuard();
    connect(guard);
    vi.advanceTimersByTime(100_000);
    guard.touchActivity();
    // markConnected is idempotent while connected.
    guard.markConnected();

    for (let i = 0; i < 29; i++) {
      vi.advanceTimersByTime(60_000);
      guard.touchActivity();
    }

    expect(onSessionMaxDuration).toHaveBeenCalledTimes(1);
  });

  it('fires onFirstResponseTimeout and cancelResponse clears the response timer', () => {
    const { guard, onFirstResponseTimeout, onResponseTimeout } = makeGuard();
    connect(guard);
    guard.startResponse('turn-1');
    expect(guard.activeTurnId).toBe('turn-1');

    vi.advanceTimersByTime(7_999);
    expect(onFirstResponseTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onFirstResponseTimeout).toHaveBeenCalledTimes(1);
    expect(onFirstResponseTimeout).toHaveBeenCalledWith('turn-1');
    expect(onResponseTimeout).not.toHaveBeenCalled();
    expect(guard.activeTurnId).toBe('turn-1');

    guard.cancelResponse('turn-1');
    expect(guard.activeTurnId).toBeNull();

    vi.advanceTimersByTime(60_000);
    expect(onFirstResponseTimeout).toHaveBeenCalledTimes(1);
    expect(onResponseTimeout).not.toHaveBeenCalled();
  });

  it('markFirstAudio clears the first-response timeout but not the response timeout', () => {
    const { guard, onFirstResponseTimeout, onResponseTimeout } = makeGuard();
    connect(guard);
    guard.startResponse('turn-1');

    vi.advanceTimersByTime(4_000);
    guard.markFirstAudio('turn-1');
    vi.advanceTimersByTime(10_000);
    // Repeated audio chunks must not reset the entire-response deadline.
    guard.markFirstAudio('turn-1');

    vi.advanceTimersByTime(15_999);
    expect(onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(onResponseTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(onResponseTimeout).toHaveBeenCalledTimes(1);
    expect(onResponseTimeout).toHaveBeenCalledWith('turn-1');
    expect(guard.activeTurnId).toBeNull();
  });

  it('endResponse and cancelResponse clear both response timers', () => {
    const endHarness = makeGuard();
    connect(endHarness.guard);
    endHarness.guard.startResponse('turn-end');
    vi.advanceTimersByTime(2_000);
    endHarness.guard.endResponse('turn-end');
    expect(endHarness.guard.activeTurnId).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(endHarness.onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(endHarness.onResponseTimeout).not.toHaveBeenCalled();

    const cancelHarness = makeGuard();
    connect(cancelHarness.guard);
    cancelHarness.guard.startResponse('turn-cancel');
    vi.advanceTimersByTime(2_000);
    cancelHarness.guard.cancelResponse();
    expect(cancelHarness.guard.activeTurnId).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(cancelHarness.onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(cancelHarness.onResponseTimeout).not.toHaveBeenCalled();
  });

  it('a new response supersedes the previous turn and ignores stale marks', () => {
    const { guard, onFirstResponseTimeout, onResponseTimeout } = makeGuard();
    connect(guard);
    guard.startResponse('turn-1');
    vi.advanceTimersByTime(4_000);
    guard.startResponse('turn-2');
    expect(guard.activeTurnId).toBe('turn-2');

    // Stale marks and finishes for turn-1 must not affect turn-2.
    guard.markFirstAudio('turn-1');
    guard.endResponse('turn-1');
    guard.cancelResponse('turn-1');

    vi.advanceTimersByTime(7_999);
    expect(onFirstResponseTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFirstResponseTimeout).toHaveBeenCalledTimes(1);
    expect(onFirstResponseTimeout).toHaveBeenCalledWith('turn-2');
    expect(guard.activeTurnId).toBe('turn-2');

    guard.markFirstAudio('turn-2');
    vi.advanceTimersByTime(21_999);
    expect(onResponseTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onResponseTimeout).toHaveBeenCalledTimes(1);
    expect(onResponseTimeout).toHaveBeenCalledWith('turn-2');
    expect(guard.activeTurnId).toBeNull();
  });

  it('ignores response marks and finishes when no turn is active', () => {
    const { guard, onFirstResponseTimeout, onResponseTimeout } = makeGuard();
    connect(guard);

    guard.markFirstAudio('ghost');
    guard.endResponse('ghost');
    guard.cancelResponse('ghost');

    vi.advanceTimersByTime(60_000);
    expect(guard.activeTurnId).toBeNull();
    expect(onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(onResponseTimeout).not.toHaveBeenCalled();
  });

  it('stop clears all timers and suppresses callbacks afterwards', () => {
    const { guard, onConnectTimeout, onSessionIdle, onSessionMaxDuration } = makeGuard();
    guard.startConnecting();
    guard.stop();

    expect(guard.isConnected).toBe(false);
    expect(guard.activeTurnId).toBeNull();
    vi.advanceTimersByTime(10_000_000);
    expect(onConnectTimeout).not.toHaveBeenCalled();
    expect(onSessionIdle).not.toHaveBeenCalled();
    expect(onSessionMaxDuration).not.toHaveBeenCalled();

    // Repeated stop/dispose and post-stop calls are safe no-ops.
    guard.stop();
    guard.dispose();
    guard.startConnecting();
    guard.markConnected();
    guard.touchActivity();
    guard.startResponse('turn-after-stop');
    guard.markFirstAudio('turn-after-stop');
    guard.endResponse('turn-after-stop');
    guard.cancelResponse('turn-after-stop');

    expect(guard.isConnected).toBe(false);
    expect(guard.activeTurnId).toBeNull();
    vi.advanceTimersByTime(10_000_000);
    expect(onConnectTimeout).not.toHaveBeenCalled();
    expect(onSessionIdle).not.toHaveBeenCalled();
    expect(onSessionMaxDuration).not.toHaveBeenCalled();

    const disposed = makeGuard();
    connect(disposed.guard);
    disposed.guard.startResponse('turn-1');
    disposed.guard.dispose();
    vi.advanceTimersByTime(10_000_000);
    expect(disposed.onSessionIdle).not.toHaveBeenCalled();
    expect(disposed.onSessionMaxDuration).not.toHaveBeenCalled();
    expect(disposed.onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(disposed.onResponseTimeout).not.toHaveBeenCalled();
  });

  it('disables timeouts configured as zero', () => {
    const {
      guard,
      onConnectTimeout,
      onSessionIdle,
      onSessionMaxDuration,
      onFirstResponseTimeout,
      onResponseTimeout,
    } = makeGuard({
      connectMs: 0,
      idleMs: 0,
      maxSessionMs: 0,
      firstResponseMs: 0,
      responseMs: 0,
    });

    guard.startConnecting();
    guard.markConnected();
    guard.touchActivity();
    guard.startResponse('turn-1');
    guard.markFirstAudio('turn-1');

    vi.advanceTimersByTime(10_000_000);
    expect(onConnectTimeout).not.toHaveBeenCalled();
    expect(onSessionIdle).not.toHaveBeenCalled();
    expect(onSessionMaxDuration).not.toHaveBeenCalled();
    expect(onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(onResponseTimeout).not.toHaveBeenCalled();
  });

  it('disables timeouts explicitly configured as undefined while keeping other defaults', () => {
    const disabled = makeGuard({
      connectMs: undefined,
      idleMs: undefined,
      maxSessionMs: undefined,
      firstResponseMs: undefined,
      responseMs: undefined,
    });

    disabled.guard.startConnecting();
    disabled.guard.markConnected();
    disabled.guard.touchActivity();
    disabled.guard.startResponse('turn-1');
    disabled.guard.markFirstAudio('turn-1');
    vi.advanceTimersByTime(10_000_000);

    expect(disabled.onConnectTimeout).not.toHaveBeenCalled();
    expect(disabled.onSessionIdle).not.toHaveBeenCalled();
    expect(disabled.onSessionMaxDuration).not.toHaveBeenCalled();
    expect(disabled.onFirstResponseTimeout).not.toHaveBeenCalled();
    expect(disabled.onResponseTimeout).not.toHaveBeenCalled();

    // Undefined only disables the specified key; other timeouts still use defaults.
    const partial = makeGuard({ connectMs: undefined });
    partial.guard.startConnecting();
    vi.advanceTimersByTime(60_000);
    expect(partial.onConnectTimeout).not.toHaveBeenCalled();

    partial.guard.markConnected();
    partial.guard.startResponse('turn-2');
    vi.advanceTimersByTime(DEFAULT_REALTIME_TIMEOUTS.firstResponseMs);
    expect(partial.onFirstResponseTimeout).toHaveBeenCalledTimes(1);
    expect(partial.onFirstResponseTimeout).toHaveBeenCalledWith('turn-2');
  });
});
