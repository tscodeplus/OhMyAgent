/**
 * A `WorkerTransport` that emits a scripted stdout/stderr and exit code, so the
 * plane's admission, lifecycle and retention paths run without an SSH host.
 *
 * `hang: true` is the same seam for the timeout / cancel / queue tests: the run
 * never finishes on its own, exactly like a codex invocation that is still
 * compiling, and only `terminate()` resolves it.
 */

import type {
  WorkerTransport,
  WorkerTransportRequest,
  WorkerTransportResult,
  WorkerTransportRun,
} from '../../src/bots/ssh-transport.js';

export interface FakeScript {
  /** stdout lines, delivered in order. */
  lines?: string[];
  stderr?: string[];
  exitCode?: number | null;
  /** Never resolves until `terminate()` — for timeout / cancel / queue tests. */
  hang?: boolean;
  /**
   * Resolve this long after the scripted lines — a job that is slow but alive,
   * for the silence watchdog tests (it must clear on the first line and never fire).
   */
  resolveAfterMs?: number;
  /**
   * Called before each stdout line: lets a test advance the plane's injected
   * clock between lines (the ≥3 s progress throttle, §16.4).
   */
  beforeLine?: () => void;
  /**
   * Deliver every scripted line, then never finish on its own.
   *
   * This is the hang that `final_grace_ms` exists for: the harness said everything
   * it had to say (its `final` event is in `lines`) and the transport still does
   * not close, because on Windows a grandchild keeps the inherited stdout pipe
   * open. Only `terminate()` ends it.
   */
  hangAfterLines?: boolean;
}

export type FakeScriptSource = FakeScript | ((request: WorkerTransportRequest) => FakeScript);

export class FakeTransport implements WorkerTransport {
  readonly requests: WorkerTransportRequest[] = [];
  readonly terminated: boolean[] = [];
  private readonly source: FakeScriptSource;

  constructor(source: FakeScriptSource = {}) {
    this.source = source;
  }

  get lastRequest(): WorkerTransportRequest | undefined {
    return this.requests[this.requests.length - 1];
  }

  run(request: WorkerTransportRequest): WorkerTransportRun {
    const index = this.requests.length;
    this.requests.push(request);
    this.terminated.push(false);
    const script = typeof this.source === 'function' ? this.source(request) : this.source;

    let resolveDone!: (result: WorkerTransportResult) => void;
    const done = new Promise<WorkerTransportResult>((resolve) => {
      resolveDone = resolve;
    });

    let cancelled = false;
    const stderr = (script.stderr ?? []).join('\n');

    const terminate = (): void => {
      this.terminated[index] = true;
      cancelled = true;
      // A real SIGTERM closes the channel, which ends `done`; the fake does the
      // same so the plane's await never hangs in a test.
      resolveDone({ exitCode: null, stderr, cancelled: true });
    };

    if (!script.hang) {
      // A microtask, not a synchronous call: the plane installs its per-job state
      // (pid, terminate) between `run()` returning and the first line arriving.
      queueMicrotask(() => {
        for (const line of script.lines ?? []) {
          script.beforeLine?.();
          request.onStdoutLine?.(line);
        }
        for (const line of script.stderr ?? []) request.onStderrLine?.(line);
        const finish = (): void =>
          resolveDone({ exitCode: script.exitCode ?? 0, stderr, cancelled });
        if (script.hangAfterLines) return;
        if (script.resolveAfterMs) setTimeout(finish, script.resolveAfterMs);
        else finish();
      });
    }

    return { pid: 4_000 + index, done, terminate };
  }
}
