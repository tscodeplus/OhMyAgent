import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  startProgressHeartbeat,
} from '../../src/shared/progress-heartbeat.js';

describe('startProgressHeartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks the progress sink with the elapsed time', () => {
    const seen: string[] = [];
    const heartbeat = startProgressHeartbeat(
      (text) => seen.push(text),
      (elapsedMs) => `elapsed ${Math.round(elapsedMs / 1000)}s`,
    );

    vi.advanceTimersByTime(DEFAULT_HEARTBEAT_INTERVAL_MS);
    vi.advanceTimersByTime(DEFAULT_HEARTBEAT_INTERVAL_MS);
    heartbeat.stop();

    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('elapsed 30s');
    expect(seen[1]).toContain('elapsed 60s');
  });

  it('stops ticking after stop() and is idempotent', () => {
    const onProgress = vi.fn();
    const heartbeat = startProgressHeartbeat(onProgress, () => 'tick');

    heartbeat.stop();
    heartbeat.stop();
    vi.advanceTimersByTime(DEFAULT_HEARTBEAT_INTERVAL_MS * 3);

    expect(onProgress).not.toHaveBeenCalled();
  });

  it('is a no-op without a progress sink or with a non-positive interval', () => {
    // Neither call should throw or schedule anything.
    startProgressHeartbeat(undefined, () => 'tick').stop();
    const onProgress = vi.fn();
    startProgressHeartbeat(onProgress, () => 'tick', 0);
    vi.advanceTimersByTime(DEFAULT_HEARTBEAT_INTERVAL_MS * 2);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('never lets a throwing sink break the caller', () => {
    const heartbeat = startProgressHeartbeat(
      () => {
        throw new Error('sink exploded');
      },
      () => 'tick',
    );

    expect(() => vi.advanceTimersByTime(DEFAULT_HEARTBEAT_INTERVAL_MS)).not.toThrow();
    heartbeat.stop();
  });
});
