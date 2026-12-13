/**
 * Job recovery after the phone loses a job (§7.5).
 *
 * The failure this exists for is mundane: the gateway restarts while a twelve
 * minute install is running on the worker. Before recovery, every such row was
 * swept to `orphaned` and its conversation was told "outcome unknown" — even when
 * the job had the answer on disk the whole time, because **only the observer
 * died**. `oma-runner` keeps running, keeps writing `<jobId>.log`, and leaves
 * `<jobId>.json` with the exit code whenever it ends.
 *
 * So recovery asks the worker (`oma-runner --probe`) before it gives up, and has
 * three honest answers:
 *
 *  - **finished on the worker** — settle the row with the real status, exit code
 *    and tail; the wake then reports a fact instead of a shrug;
 *  - **still running** — keep the row `running` and watch it until it ends, so a
 *    restart costs the conversation nothing but the streaming it never had;
 *  - **no trace / runner vanished** — leave the `orphaned` verdict the boot sweep
 *    wrote, which is the one case where "unknown" is the truth.
 *
 * Nothing here re-dispatches. Re-running an install that may already have
 * finished is a bigger risk than reporting it late, and the operator can always
 * ask for it again.
 */

import type { Logger } from 'pino';
import type {
  WorkerJobRepository,
  WorkerJobRow,
} from '../memory/repositories/worker-job-repository.js';
import type { WorkerJobProbe } from './job-probe.js';

/** How often a re-attached job is probed. */
export const DEFAULT_WATCH_INTERVAL_MS = 20_000;
/**
 * How long a re-attached job is watched before recovery stops and reports.
 *
 * A watchdog, not a policy: the job's own `max_wall_clock_ms` already bounded it,
 * but that clock lived in the process that died. Two hours covers the longest
 * install this layer is asked for and keeps a wedged probe from polling forever.
 */
export const DEFAULT_WATCH_LIMIT_MS = 2 * 60 * 60 * 1000;

export interface JobRecoveryDeps {
  /** Probes the worker; `undefined` when this job cannot be probed at all. */
  probe: (jobId: string) => Promise<WorkerJobProbe | undefined>;
  jobs: WorkerJobRepository;
  /** Deliver a completion notice now (the row is settled by recovery, not by a wake path). */
  wake: (jobId: string) => Promise<void>;
  logger: Logger;
  watchIntervalMs?: number;
  watchLimitMs?: number;
  now?: () => number;
}

export interface JobRecoveryReport {
  /** Rows settled here with the worker's own verdict. */
  settled: number;
  /** Rows still running on the worker; watched until they end. */
  watching: number;
  /** Rows with no better information than the boot sweep's `orphaned`. */
  unknown: number;
}

export class JobRecovery {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  private readonly watchIntervalMs: number;
  private readonly watchLimitMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: JobRecoveryDeps) {
    this.watchIntervalMs = deps.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
    this.watchLimitMs = deps.watchLimitMs ?? DEFAULT_WATCH_LIMIT_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Probe every row a previous process left live.
   *
   * Called once, after the server listens (a wake is a whole agent turn and needs
   * the channels). Never throws: a probe that fails is the `unknown` case, which
   * is what the row already says.
   */
  async recover(rows: readonly WorkerJobRow[]): Promise<JobRecoveryReport> {
    const report: JobRecoveryReport = { settled: 0, watching: 0, unknown: 0 };
    for (const row of rows) {
      if (this.stopped) break;
      try {
        await this.recoverOne(row, report);
      } catch (err) {
        report.unknown += 1;
        this.deps.logger.warn({ err, jobId: row.id }, '[bots] job recovery failed for one job');
      }
    }
    if (report.settled + report.watching + report.unknown > 0) {
      this.deps.logger.info(report, '[bots] interrupted jobs probed');
    }
    return report;
  }

  /** Stop watching (shutdown). Rows keep their current status for the next boot. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private async recoverOne(row: WorkerJobRow, report: JobRecoveryReport): Promise<void> {
    // A queued row never started: nothing to probe, and "it never ran" is a
    // different sentence from "we do not know" — the wake says so.
    if (row.status === 'queued') {
      this.markPending(row.id, 'never_started');
      // The row is already `orphaned` (the boot sweep wrote that) and it will
      // never run, so no completion wake will ever fire for it. Deliver the
      // notice now, or the conversation that dispatched it is never told.
      await this.wakeSafely(row.id);
      report.unknown += 1;
      return;
    }
    // A job that already ended (a previous boot settled it) is not recovery's
    // business; only the wake may still be owed.
    if (row.ended_at) {
      report.unknown += 1;
      return;
    }

    const probe = await this.deps.probe(row.id);
    if (!probe || !probe.found) {
      this.markUnknown(row);
      report.unknown += 1;
      return;
    }
    if (probe.state === 'running') {
      this.watch(row, probe);
      report.watching += 1;
      return;
    }
    if (probe.state === 'lost') {
      this.markUnknown(row, 'runner_vanished');
      report.unknown += 1;
      return;
    }
    this.settle(row, probe);
    report.settled += 1;
  }

  /**
   * Leave the pessimistic verdict, explicitly.
   *
   * The boot sweep already wrote `orphaned` for these rows, but recovery must not
   * depend on having run after it: a row it cannot explain is stamped here too, so
   * the state is true even if the sweep order changes later.
   */
  private markUnknown(row: WorkerJobRow, note?: string): void {
    try {
      this.deps.jobs.update(row.id, {
        status: 'orphaned',
        endedAt: row.ended_at ?? this.now(),
      });
    } catch (err) {
      this.deps.logger.warn({ err, jobId: row.id }, '[bots] could not stamp an unexplained job');
    }
    this.markPending(row.id, note ?? 'no_trace_on_worker');
  }

  /** Keep a still-running job: row back to `running`, and probe until it ends. */
  private watch(row: WorkerJobRow, probe: WorkerJobProbe): void {
    this.deps.jobs.update(row.id, {
      status: 'running',
      // No local handle owns it, so nothing can cancel it — but the row must not
      // read as "swept at boot" while the worker is demonstrably still working.
      outputTail: probe.tail || undefined,
    });
    this.markPending(row.id, 'watching_after_restart');
    const deadline = this.now() + this.watchLimitMs;
    this.deps.logger.info(
      { jobId: row.id, worker: probe.workerId, pid: probe.pid },
      '[bots] re-attached to a job still running on the worker',
    );
    this.scheduleTick(row, deadline);
  }

  private scheduleTick(row: WorkerJobRow, deadline: number): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(row.id);
      void this.tick(row, deadline);
    }, this.watchIntervalMs);
    timer.unref?.();
    this.timers.set(row.id, timer);
  }

  private async tick(row: WorkerJobRow, deadline: number): Promise<void> {
    if (this.stopped) return;
    let probe: WorkerJobProbe | undefined;
    try {
      probe = await this.deps.probe(row.id);
    } catch (err) {
      this.deps.logger.debug({ err, jobId: row.id }, '[bots] watch probe failed');
    }
    if (this.stopped) return;

    if (probe && (probe.state === 'success' || probe.state === 'error' || probe.state === 'lost')) {
      if (probe.state === 'lost') {
        this.markUnknown(row, 'runner_vanished');
      } else {
        this.settle(row, probe);
      }
      await this.wakeSafely(row.id);
      return;
    }
    if (this.now() >= deadline) {
      // Still running past the watch limit: stop watching and say exactly that.
      // The row keeps `running` — the worker may yet answer on its own.
      this.deps.logger.warn({ jobId: row.id }, '[bots] stopped watching a job after the limit');
      this.markPending(row.id, 'watch_limit_reached');
      await this.wakeSafely(row.id);
      return;
    }
    this.scheduleTick(row, deadline);
  }

  /** Write the worker's verdict onto the row. */
  private settle(row: WorkerJobRow, probe: WorkerJobProbe): void {
    const endedAt = probe.endedAt ?? this.now();
    this.deps.jobs.update(row.id, {
      status: probe.state === 'success' ? 'success' : 'error',
      exitCode: probe.exitCode,
      endedAt,
      outputTail: probe.tail,
      outputFull: undefined,
    });
    this.markPending(row.id, 'recovered_after_restart');
    this.deps.logger.info(
      {
        jobId: row.id,
        worker: probe.workerId,
        status: probe.state === 'success' ? 'success' : 'error',
        exitCode: probe.exitCode,
        elapsedMs: Math.max(0, endedAt - (row.started_at ?? endedAt)),
      },
      '[bots] interrupted job settled from the worker state file',
    );
  }

  private markPending(jobId: string, note: string): void {
    try {
      this.deps.jobs.markWake(jobId, 'pending', note);
    } catch (err) {
      this.deps.logger.warn({ err, jobId }, '[bots] could not mark a recovered job for its notice');
    }
  }

  /** A wake failure is logged, never rethrown (§17.2: a push is a side effect). */
  private async wakeSafely(jobId: string): Promise<void> {
    try {
      await this.deps.wake(jobId);
    } catch (err) {
      this.deps.logger.warn({ err, jobId }, '[bots] wake after recovery failed');
    }
  }
}
