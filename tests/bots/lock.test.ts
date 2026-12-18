/**
 * Per-`(worker, cwd)` serialisation (§10, §13 step 5).
 *
 * The property that matters is that a second job on the same directory *waits*
 * and that the wait cannot leak the key: a released-but-never-handed-over key
 * would freeze every later job on that cwd, so the hand-over, the timeout and
 * the abort paths are all tested.
 */

import { describe, expect, it } from 'vitest';
import { KeyedLock, LockAbortedError, LockTimeoutError } from '../../src/bots/lock';

const KEY = 'win-main\u0000E:\\Code\\shop';

describe('KeyedLock', () => {
  it('grants a free key immediately', () => {
    const lock = new KeyedLock();
    const release = lock.tryAcquire(KEY);
    expect(release).toBeDefined();
    expect(lock.isBusy(KEY)).toBe(true);
    release!();
    expect(lock.isBusy(KEY)).toBe(false);
  });

  it('refuses a second tryAcquire while the key is held', () => {
    const lock = new KeyedLock();
    lock.tryAcquire(KEY);
    expect(lock.tryAcquire(KEY)).toBeUndefined();
  });

  it('keeps different keys independent', () => {
    const lock = new KeyedLock();
    const first = lock.tryAcquire(KEY);
    expect(lock.tryAcquire('win-main\u0000D:\\data')).toBeDefined();
    expect(lock.busyKeys()).toHaveLength(2);
    first!();
  });

  it('hands the key to the queued waiter, in order', async () => {
    const lock = new KeyedLock();
    const order: string[] = [];
    const first = lock.tryAcquire(KEY)!;
    const second = lock.acquire(KEY).then((release) => {
      order.push('second');
      return release;
    });
    const third = lock.acquire(KEY).then((release) => {
      order.push('third');
      return release;
    });

    // Handing over does not free the key: a third caller still queues.
    first();
    const releaseSecond = await second;
    expect(order).toEqual(['second']);
    expect(lock.isBusy(KEY)).toBe(true);

    releaseSecond();
    const releaseThird = await third;
    expect(order).toEqual(['second', 'third']);
    releaseThird();
    expect(lock.isBusy(KEY)).toBe(false);
  });

  it('is idempotent when a release is called twice', async () => {
    const lock = new KeyedLock();
    const release = lock.tryAcquire(KEY)!;
    release();
    release();
    const again = await lock.acquire(KEY);
    expect(lock.isBusy(KEY)).toBe(true);
    again();
  });

  it('reset drops a leaked key and hands it to the queued waiter', async () => {
    const lock = new KeyedLock();
    lock.tryAcquire(KEY); // leaked: the release was never called and is gone
    const waiting = lock.acquire(KEY);

    lock.reset(KEY);
    const release = await waiting;
    expect(lock.isBusy(KEY)).toBe(true);
    release();
    expect(lock.isBusy(KEY)).toBe(false);
  });

  it('reset frees the key when nobody is waiting', () => {
    const lock = new KeyedLock();
    lock.tryAcquire(KEY);
    lock.reset(KEY);
    expect(lock.isBusy(KEY)).toBe(false);
  });

  it('times out a wait and leaves the queue clean', async () => {
    const lock = new KeyedLock();
    const holder = lock.tryAcquire(KEY)!;
    await expect(lock.acquire(KEY, { timeoutMs: 10 })).rejects.toBeInstanceOf(LockTimeoutError);
    holder();
    // The key is free again — the timed-out waiter did not leave a ghost entry.
    const release = await lock.acquire(KEY, { timeoutMs: 10 });
    expect(lock.isBusy(KEY)).toBe(true);
    release();
  });

  it('aborts a queued wait, which is how a queued job is cancelled', async () => {
    const lock = new KeyedLock();
    const holder = lock.tryAcquire(KEY)!;
    const controller = new AbortController();
    const waiting = lock.acquire(KEY, { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(LockAbortedError);
    holder();
    expect(lock.isBusy(KEY)).toBe(false);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const lock = new KeyedLock();
    lock.tryAcquire(KEY);
    const controller = new AbortController();
    controller.abort();
    await expect(lock.acquire(KEY, { signal: controller.signal })).rejects.toBeInstanceOf(
      LockAbortedError,
    );
  });
});
