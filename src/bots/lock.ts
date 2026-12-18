/**
 * Per-key in-memory lock (§10 "同一目录两个 job 并发", §13 step 5).
 *
 * The key is `(worker, cwd)`: two agent CLIs editing the same worktree at once
 * fight over the git index and the lock files, so the second job **queues**
 * (stays `queued` in `worker_jobs`, which is what the UI shows) instead of
 * running in parallel. The job table is the audit trail; this map is only the
 * scheduling decision, and it is deliberately memory-only — a restart has no
 * live jobs to protect (they are swept to `orphaned` at boot, §7.5).
 */

export type LockRelease = () => void;

/** The wait exceeded the caller's deadline; the job is marked `timeout`. */
export class LockTimeoutError extends Error {
  constructor(key: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for the lock on ${key}`);
    this.name = 'LockTimeoutError';
  }
}

/** The wait was aborted (a `worker_cancel` while the job was still queued). */
export class LockAbortedError extends Error {
  constructor(key: string) {
    super(`Cancelled while waiting for the lock on ${key}`);
    this.name = 'LockAbortedError';
  }
}

type Waiter = (release: LockRelease) => void;

export interface AcquireOptions {
  /** 0/undefined waits forever (the caller is responsible for its own ceiling). */
  timeoutMs?: number;
  /** Aborts a queued wait, e.g. `worker_cancel` on a job that never started. */
  signal?: AbortSignal;
}

export class KeyedLock {
  private readonly holders = new Set<string>();
  private readonly waiters = new Map<string, Waiter[]>();

  /**
   * Take the key if it is free, without queueing. The plane uses this to answer
   * `worker_run` honestly ("running" vs "queued") without making the tool wait
   * for another job's whole runtime.
   */
  tryAcquire(key: string): LockRelease | undefined {
    if (this.holders.has(key)) return undefined;
    this.holders.add(key);
    return this.makeRelease(key);
  }

  /**
   * Take the key, or wait for the current holder to release it. Rejects with
   * {@link LockTimeoutError} / {@link LockAbortedError}.
   */
  acquire(key: string, options: AcquireOptions = {}): Promise<LockRelease> {
    const immediate = this.tryAcquire(key);
    if (immediate) return Promise.resolve(immediate);

    return new Promise<LockRelease>((resolve, reject) => {
      const queue = this.waiters.get(key) ?? [];
      this.waiters.set(key, queue);

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      };
      const detach = () => {
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        if (queue.length === 0) this.waiters.delete(key);
      };

      const waiter: Waiter = (release) => {
        if (settled) {
          // Ownership arrived after we gave up on it: pass it on immediately
          // instead of leaking the key.
          release();
          return;
        }
        settled = true;
        cleanup();
        resolve(release);
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        detach();
        reject(error);
      };

      queue.push(waiter);

      const timeoutMs = options.timeoutMs ?? 0;
      if (timeoutMs > 0) {
        timer = setTimeout(() => fail(new LockTimeoutError(key, timeoutMs)), timeoutMs);
        timer.unref?.();
      }
      if (options.signal) {
        if (options.signal.aborted) {
          fail(new LockAbortedError(key));
          return;
        }
        onAbort = () => fail(new LockAbortedError(key));
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * Drop a key whose holder leaked (the release was never called and can
   * never be): the next waiter takes over, or the key becomes free. Only for
   * a holder known to be gone - a live holder would lose its exclusivity.
   */
  reset(key: string): void {
    this.handOver(key);
  }

  isBusy(key: string): boolean {
    return this.holders.has(key);
  }

  /** Keys currently held — diagnostics and tests. */
  busyKeys(): string[] {
    return [...this.holders];
  }

  private makeRelease(key: string): LockRelease {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.handOver(key);
    };
  }

  private handOver(key: string): void {
    const queue = this.waiters.get(key);
    const next = queue?.shift();
    if (next) {
      if (queue && queue.length === 0) this.waiters.delete(key);
      // The key never leaves `holders` during a hand-over: the waiting job
      // becomes the holder, so a third job still queues behind it.
      next(this.makeRelease(key));
      return;
    }
    this.holders.delete(key);
  }
}
