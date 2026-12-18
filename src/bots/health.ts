/**
 * The worker health probe (§7.5's `workers.status`, §13 step 0's pre-flight).
 *
 * One SSH command per worker asks the two questions that decide whether a
 * dispatch can work at all: does `node` answer (the runner is a node script), and
 * does each harness this worker claims to run know its own name
 * (`<harness> --version`). The verdict is written back to `workers.status` /
 * `workers.last_seen_at` through {@link WorkerRepository}, which is what
 * `/bot health` and the WebUI's worker list read — the probe keeps no state of
 * its own, so a restart loses nothing.
 *
 * Three properties are deliberate:
 *
 *  1. **one round trip per worker.** N questions over N ssh invocations would
 *     cost N connection handshakes and, when the host is down, N
 *     `ConnectTimeout`s. A single command answers "unreachable" as fast as it
 *     answers "healthy", which is what keeps the probe inside its deadline.
 *  2. **presence, not parsing.** The far side prints one marker line per check
 *     (`OMA-HEALTH-<state>-<key>`) from `echo`, so no harness output format is
 *     understood here: an upgrade that changes the prose of `--version` changes
 *     nothing. The version string is whatever line the CLI printed just before
 *     its marker — a bonus for the card, never a dependency.
 *  3. **never an exception.** A probe is awaited by a chat turn; ssh missing, a
 *     dead host, a garbled answer and a wedged channel all end as a `status`,
 *     never as a throw (§17.2's error boundary).
 *
 * The command grammar (`<check> && echo ok || echo missing`, chained with `&&`)
 * is the intersection of cmd.exe, PowerShell 7 and POSIX sh: every check ends in
 * an `echo`, so the chain never short-circuits and one missing harness cannot
 * hide the ones after it, and the whole line still exits 0. (PowerShell 5.1 has
 * no `&&`; a host whose sshd `DefaultShell` is 5.1 answers `unreachable` with the
 * parser error in `error` — see docs/BOT.md.)
 */

import type { Logger } from 'pino';
import type { AppConfig, WorkerConfig } from '../app/types.js';
import {
  type WorkerRepository,
  type WorkerStatus,
} from '../memory/repositories/worker-repository.js';
import {
  quoteRemoteArg,
  toSshTarget,
  type WorkerTransport,
  type WorkerTransportResult,
} from './ssh-transport.js';

/**
 * Total budget for one worker. §7.5 promises a probe is cheap enough to run on
 * demand from a chat, so it is capped here rather than by the caller.
 */
export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
/** SIGTERM → SIGKILL grace inside that budget, as everywhere else (§7.5). */
export const DEFAULT_PROBE_KILL_GRACE_MS = 2_000;

/** The `echo` marker each check prints; `state` is `ok` or `missing`. */
const MARKER_PREFIX = 'OMA-HEALTH-';
const MARKER_PATTERN = /^OMA-HEALTH-(ok|missing)-([A-Za-z0-9_-]+)$/;
/** PowerShell error records arrive coloured; a card wants the text. */
const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;

/** One harness's answer on one worker. */
export interface HarnessProbe {
  harness: string;
  present: boolean;
  /** First line the CLI printed for `--version`, when it exited 0. */
  version: string | null;
}

/**
 * The probe's verdict for one worker.
 *
 * `status` answers "can this worker be driven", which is why a missing harness
 * does not downgrade it: the host is fine, one CLI is not, and that is a
 * per-harness fact both callers render. `unknown` is reserved for "never probed"
 * and for a worker id the bot may not touch.
 */
export interface WorkerProbeResult {
  workerId: string;
  status: WorkerStatus;
  nodePresent: boolean;
  /** `node -v` output, e.g. `v22.4.0`. */
  nodeVersion: string | null;
  harnesses: HarnessProbe[];
  /** Epoch ms of this probe. */
  checkedAt: number;
  elapsedMs: number;
  /** True when the deadline ended the probe instead of the far side answering. */
  timedOut: boolean;
  /** Why the probe could not answer — ssh error, timeout, unknown worker id. */
  error?: string;
}

/**
 * The remote command for one worker (§13 step 0):
 *
 *   `node -v && echo OMA-HEALTH-ok-node || echo OMA-HEALTH-missing-node && codex --version …`
 *
 * Built only from `workers:` config — the harness ids are a closed set
 * (`WorkerHarnessId`), `shell`/`runner`/`elevated_root` are paths already quoted
 * by {@link quoteRemoteArg}, and `exec_shell` is a closed enum — so nothing here
 * is user text.
 *
 * `exec` is the one harness that is not a CLI: it is `oma-runner` in a mode, so
 * `exec --version` answered nothing (on POSIX `exec` is a shell builtin and
 * errors; on Windows it does not exist at all). Its check is the runner's own
 * `--check`, which tests what an exec job actually needs: the interpreter named
 * by `exec_shell` is runnable, and the elevation bridge exists when configured.
 */
export function buildHealthProbeCommand(worker: WorkerConfig): string {
  const checks: Array<{ key: string; command: string }> = [
    { key: 'node', command: `${quoteRemoteArg(worker.shell, worker.os)} -v` },
    ...worker.harnesses.map((harness) => ({
      key: harness,
      command: harness === 'exec' ? execCheckCommand(worker) : `${harness} --version`,
    })),
  ];
  return checks
    .map(
      ({ key, command }) =>
        `${command} && echo ${MARKER_PREFIX}ok-${key} || echo ${MARKER_PREFIX}missing-${key}`,
    )
    .join(' && ');
}

/**
 * `oma-runner --check` for this worker, with the same shape a dispatch uses.
 *
 * A wrong `runner` path is still answered: the shell fails, the `||` marker
 * fires, and the card says `exec` missing instead of hiding it in stderr.
 */
function execCheckCommand(worker: WorkerConfig): string {
  const parts = [
    quoteRemoteArg(worker.shell, worker.os),
    quoteRemoteArg(worker.runner, worker.os),
    '--check',
    '--exec-shell',
    worker.exec_shell,
  ];
  if (worker.elevated_root) {
    parts.push('--elevated', quoteRemoteArg(worker.elevated_root, worker.os));
  }
  return parts.join(' ');
}

/** What the marker lines say, independent of anything else the command printed. */
export interface ProbeOutput {
  nodePresent: boolean;
  nodeVersion: string | null;
  harnesses: HarnessProbe[];
  /** True when at least one marker came back — ssh reached a shell that answered. */
  answered: boolean;
}

/**
 * Parse the marker lines (§7.5).
 *
 * The version of a check is the last non-marker line printed before its `ok`
 * marker, which is how `<harness> --version` reports itself without the far side
 * having to capture output (impossible in one line across three shells).
 */
export function parseHealthProbeOutput(
  worker: WorkerConfig,
  lines: readonly string[],
): ProbeOutput {
  const states = new Map<string, { present: boolean; version: string | null }>();
  let lastPlain: string | null = null;

  for (const raw of lines) {
    // ssh keeps the far side's line endings: a Windows answer is `…\r`.
    const line = raw.replace(/\r$/, '').trim();
    if (line.length === 0) continue;
    const marker = MARKER_PATTERN.exec(line);
    if (!marker) {
      lastPlain = line;
      continue;
    }
    const present = marker[1] === 'ok';
    states.set(marker[2], { present, version: present ? lastPlain : null });
    lastPlain = null;
  }

  const node = states.get('node');
  return {
    nodePresent: node?.present === true,
    nodeVersion: node?.present === true ? (node.version ?? null) : null,
    harnesses: worker.harnesses.map((harness) => {
      const found = states.get(harness);
      return {
        harness,
        present: found?.present === true,
        version: found?.present === true ? (found.version ?? null) : null,
      };
    }),
    answered: states.size > 0,
  };
}

export interface WorkerHealthProbeOptions {
  config: AppConfig;
  logger: Logger;
  workerRepository: WorkerRepository;
  /** Test seam; defaults to {@link SshTransport}. */
  transport: WorkerTransport;
  now?: () => number;
  timeoutMs?: number;
  killGraceMs?: number;
}

export class WorkerHealthProbe {
  private config: AppConfig;
  private readonly logger: Logger;
  private readonly workers: WorkerRepository;
  private readonly transport: WorkerTransport;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;

  constructor(options: WorkerHealthProbeOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.workers = options.workerRepository;
    this.transport = options.transport;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.killGraceMs = Math.min(options.killGraceMs ?? DEFAULT_PROBE_KILL_GRACE_MS, this.timeoutMs);
  }

  /** Every worker as configured in `workers:` (not the table: config is the truth). */
  list(): WorkerConfig[] {
    return [...(this.config.workers ?? [])];
  }

  /** Swap the config this probe reads, for hot reload (`workers:`, `bots:`). */
  updateConfig(config: AppConfig): void {
    this.config = config;
  }

  /**
   * The workers a caller may probe.
   *
   * With a bot id the answer is that bot's `workers:` allowlist — the same list
   * `worker_run` refuses out of (`worker_not_allowed`), so a bot cannot use the
   * health probe to reach a host it may not dispatch to (§9.1). Without one
   * (an unbound chat asking for diagnostics) it is every configured worker.
   */
  allowedFor(botId?: string): WorkerConfig[] {
    if (!botId) return this.list();
    const bot = this.config.bots?.items.find((item) => item.id === botId);
    if (!bot) return [];
    return this.list().filter((worker) => bot.workers.includes(worker.id));
  }

  /**
   * The persisted sighting of a worker, or `null` when it has never answered.
   *
   * A caller that has just probed does not need the clock twice, but an
   * `unreachable` worker needs "how long has it been gone", and only the row
   * knows that (`updateHealth` keeps the previous success, §7.5).
   */
  lastSeenAt(workerId: string): number | null {
    return this.workers.findById(workerId)?.last_seen_at ?? null;
  }

  /**
   * Probe one worker.
   *
   * An unknown id, or one this bot may not dispatch to, comes back as
   * `status: 'unknown'` with a reason — never as a throw, and never as a
   * connection attempt (§9.1).
   */
  async probe(workerId: string, botId?: string): Promise<WorkerProbeResult> {
    const startedAt = this.now();
    const worker = this.allowedFor(botId).find((item) => item.id === workerId);
    if (!worker) {
      return {
        workerId,
        status: 'unknown',
        nodePresent: false,
        nodeVersion: null,
        harnesses: [],
        checkedAt: startedAt,
        elapsedMs: 0,
        timedOut: false,
        error:
          this.config.workers?.some((item) => item.id === workerId) === true
            ? `bot '${String(botId ?? '')}' may not dispatch to worker '${workerId}'`
            : `worker '${workerId}' is not in workers:`,
      };
    }

    const lines: string[] = [];
    const stderr: string[] = [];
    const run = this.transport.run({
      target: toSshTarget(worker),
      command: buildHealthProbeCommand(worker),
      // Nothing to send: the probe command reads no stdin, and closing it is what
      // keeps a far-side shell from waiting for input (§7.2).
      prompt: '',
      onStdoutLine: (line) => lines.push(line),
      onStderrLine: (line) => stderr.push(line),
    });

    let timedOut = false;
    const killTimer = setTimeout(
      () => {
        timedOut = true;
        run.terminate(this.killGraceMs);
      },
      Math.max(0, this.timeoutMs - this.killGraceMs),
    );
    killTimer.unref?.();
    const deadline = createDeadline(this.timeoutMs);

    try {
      // `terminate()` resolves `done` on a well-behaved transport, but a turn must
      // not depend on that: the hard deadline is what makes `probe()` safe to await.
      const result = await Promise.race<WorkerTransportResult | undefined>([
        run.done,
        deadline.promise,
      ]);
      const parsed = parseHealthProbeOutput(worker, lines);
      const status: WorkerStatus = parsed.nodePresent ? 'ok' : 'unreachable';

      const checkedAt = this.now();
      this.workers.updateHealth(worker.id, status, checkedAt);

      const probe: WorkerProbeResult = {
        workerId: worker.id,
        status,
        nodePresent: parsed.nodePresent,
        nodeVersion: parsed.nodeVersion,
        harnesses: parsed.harnesses,
        checkedAt,
        elapsedMs: Math.max(0, checkedAt - startedAt),
        // Either the kill timer fired, or the hard deadline ended the wait on a
        // transport that never closed.
        timedOut: timedOut || result === undefined,
      };
      const error = describeFailure(probe, result, stderr, this.timeoutMs);
      if (error) probe.error = error;

      this.logger.info(
        {
          worker: worker.id,
          status,
          node: parsed.nodeVersion,
          // Only the missing ones: the healthy list is noise in a log line.
          missingHarnesses: parsed.harnesses.filter((h) => !h.present).map((h) => h.harness),
          elapsedMs: probe.elapsedMs,
          timedOut: probe.timedOut,
        },
        '[bots] worker health probe',
      );
      return probe;
    } catch (err) {
      // A transport that throws instead of reporting is still not allowed to
      // break the turn (§17.2).
      const checkedAt = this.now();
      this.workers.updateHealth(worker.id, 'unreachable');
      this.logger.warn({ err, worker: worker.id }, '[bots] worker health probe failed');
      return {
        workerId: worker.id,
        status: 'unreachable',
        nodePresent: false,
        nodeVersion: null,
        harnesses: worker.harnesses.map((harness) => ({
          harness,
          present: false,
          version: null,
        })),
        checkedAt,
        elapsedMs: Math.max(0, checkedAt - startedAt),
        timedOut,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(killTimer);
      deadline.cancel();
    }
  }

  /**
   * Probe several workers, one after another.
   *
   * Sequential on purpose: parallel probes would open one ssh per worker at once,
   * and the deadline is per worker (§7.5) — a chat command should be slow on
   * purpose rather than open a burst of connections from a phone.
   */
  async probeAll(botId?: string): Promise<WorkerProbeResult[]> {
    const results: WorkerProbeResult[] = [];
    for (const worker of this.allowedFor(botId)) {
      results.push(await this.probe(worker.id, botId));
    }
    return results;
  }
}

/**
 * A promise that resolves after `ms`, with a cancel so no timer outlives the probe.
 * Resolves `undefined` — the caller only needs to know the deadline fired.
 */
function createDeadline(ms: number): { promise: Promise<undefined>; cancel: () => void } {
  let cancel = (): void => undefined;
  const promise = new Promise<undefined>((resolve) => {
    const handle = setTimeout(() => resolve(undefined), ms);
    handle.unref?.();
    cancel = () => clearTimeout(handle);
  });
  return { promise, cancel };
}

/** The one-line reason a probe did not come back `ok`, or `undefined` when it did not fail. */
function describeFailure(
  probe: WorkerProbeResult,
  result: WorkerTransportResult | undefined,
  stderr: readonly string[],
  timeoutMs: number,
): string | undefined {
  // No answer inside the budget: the kill timer fired, or the deadline ended the
  // wait on a transport that never closed the channel.
  if (probe.timedOut || result === undefined) return `probe timed out after ${timeoutMs}ms`;
  if (result.error) return result.error;
  if (probe.status === 'ok') return undefined;
  const detail = stripAnsi(stderr.join('\n') || result.stderr).trim();
  if (detail) return detail.slice(-500);
  return result.exitCode === null
    ? 'ssh reported no exit code'
    : `no OMA-HEALTH marker in the answer (exit ${result.exitCode}) — the far-side shell could not run the command`;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}
