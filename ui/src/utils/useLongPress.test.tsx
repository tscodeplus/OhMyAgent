import type React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useLongPress } from './useLongPress';

/** The hook only reads touches[0].clientX/Y and touches.length. */
function touch(x: number, y: number, count = 1): React.TouchEvent {
  const touches = Array.from({ length: count }, (_, i) => ({
    clientX: x + i,
    clientY: y,
  }));
  return { touches } as unknown as React.TouchEvent;
}

function mouse(): React.MouseEvent {
  return { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent;
}

describe('useLongPress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires after the delay, not before', async () => {
    const onLongPress = vi.fn();
    const { result } = renderHook(() => useLongPress(onLongPress, 500));

    await act(async () => result.current.onTouchStart(touch(10, 10)));
    await act(async () => vi.advanceTimersByTime(499));
    expect(onLongPress).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTime(1));
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('tolerates a few pixels of jitter but cancels on a real move', async () => {
    const onLongPress = vi.fn();
    const { result } = renderHook(() => useLongPress(onLongPress, 500));

    await act(async () => result.current.onTouchStart(touch(10, 10)));
    await act(async () => result.current.onTouchMove(touch(14, 13))); // 5px: still a press
    await act(async () => vi.advanceTimersByTime(500));
    expect(onLongPress).toHaveBeenCalledTimes(1);

    await act(async () => result.current.onTouchStart(touch(10, 10)));
    await act(async () => result.current.onTouchMove(touch(10, 40))); // 30px: a scroll
    await act(async () => vi.advanceTimersByTime(500));
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('ignores multi-finger touches', async () => {
    const onLongPress = vi.fn();
    const { result } = renderHook(() => useLongPress(onLongPress, 500));

    await act(async () => result.current.onTouchStart(touch(10, 10, 2)));
    await act(async () => vi.advanceTimersByTime(500));
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('swallows exactly the click that ends a long press', async () => {
    const onLongPress = vi.fn();
    const { result } = renderHook(() => useLongPress(onLongPress, 500));

    // No long press yet: a click must go through.
    const plain = mouse();
    await act(async () => result.current.onClickCapture(plain));
    expect(plain.preventDefault).not.toHaveBeenCalled();

    await act(async () => result.current.onTouchStart(touch(10, 10)));
    await act(async () => vi.advanceTimersByTime(500));

    const trailing = mouse();
    await act(async () => result.current.onClickCapture(trailing));
    expect(trailing.preventDefault).toHaveBeenCalledTimes(1);
    expect(trailing.stopPropagation).toHaveBeenCalledTimes(1);

    // Only once: the next click is a normal one again.
    const next = mouse();
    await act(async () => result.current.onClickCapture(next));
    expect(next.preventDefault).not.toHaveBeenCalled();
  });

  it('replaces the browser context menu on desktop and right-click', async () => {
    const onLongPress = vi.fn();
    const { result } = renderHook(() => useLongPress(onLongPress, 500));
    const event = mouse();

    await act(async () => result.current.onContextMenu(event));

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(onLongPress).toHaveBeenCalledWith(event);
  });

  it('clears the pending timer on unmount', async () => {
    const onLongPress = vi.fn();
    const { result, unmount } = renderHook(() => useLongPress(onLongPress, 500));

    await act(async () => result.current.onTouchStart(touch(10, 10)));
    unmount();
    await act(async () => vi.advanceTimersByTime(500));
    expect(onLongPress).not.toHaveBeenCalled();
  });
});
