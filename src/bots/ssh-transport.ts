/**
 * The SSH transport: one spawned `ssh` per job, streaming stdout lines (§7.1).
 *
 * **Why not reuse `SSHPool`** (`src/computer-use/transports/ssh-pool.ts`): its
 * shape was read line by line, and three of its properties are wrong for this
 * caller rather than merely unused —
 *
 *  1. it prepends `DISPLAY=:0` to every command (it exists for X11 automation).
 *     Sent to a Windows sshd that prefix is part of the command line and the
 *     dispatch dies before the runner starts;
 *  2. it buffers stdout and resolves only at process close, so `onLine` cannot
 *     exist — and the progress throttle (§16.4) and the event parsers need the
 *     lines while the job runs;
 *  3. it retries non-fatal exit codes, which for a 20-minute agent job would
 *     mean **running the job twice**.
 *
 * What is reused is the ssh invocation *shape*: `ControlMaster=auto` with a
 * private 0700 socket directory, `ControlPersist`, `ConnectTimeout`,
 * `StrictHostKeyChecking=accept-new|yes`, the same key and port.
 *
 * Two additions that matter here: `BatchMode=yes` (a missing key fails instead
 * of hanging on a password prompt forever) and `-T` (no TTY: a runner that
 * allocates a pty can block on terminal input, the exact hang `runner.js` closes
 * stdin to avoid, §7.2).
 */

import type { Logger } from 'pino';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WorkerConfig } from '../app/types.js';

/** Connection details of one worker, taken from config.yaml (§5.1). */
export interface SshTarget {
  host: string;
  port: number;
  user: string;
  keyPath: string;
  hostKeyChecking: 'accept-new' | 'strict';
  os: WorkerConfig['os'];
}

/**
 * `workers[]` → {@link SshTarget}. One mapping for every caller (the plane's
 * dispatch and the health probe), so the two can never disagree about which key
 * or port a worker is reached with.
 */
export function toSshTarget(worker: WorkerConfig): SshTarget {
  return {
    host: worker.host,
    port: worker.port,
    user: worker.user,
    keyPath: worker.key_path,
    hostKeyChecking: worker.host_key_checking,
    os: worker.os,
  };
}

export interface WorkerTransportRequest {
  target: SshTarget;
  /** Full remote command line — never contains the prompt (§7.1). */
  command: string;
  /** Written to the child's stdin, then stdin is closed. */
  prompt: string;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface WorkerTransportResult {
  exitCode: number | null;
  /** Last 4 KB of stderr — the harness's own error text when it fails. */
  stderr: string;
  /** True once {@link WorkerTransportRun.terminate} was called. */
  cancelled: boolean;
  /** Spawn failure (ssh missing, key rejected at spawn time). */
  error?: string;
}

export interface WorkerTransportRun {
  /** PID of the local `ssh` process, for `worker_cancel`'s `killed_pid`. */
  readonly pid: number | undefined;
  /** Resolves exactly once: on close, or on a spawn error. */
  readonly done: Promise<WorkerTransportResult>;
  /** SIGTERM now, SIGKILL after `graceMs` (§7.5). Idempotent. */
  terminate(graceMs: number): void;
}

export interface WorkerTransport {
  run(request: WorkerTransportRequest): WorkerTransportRun;
}

const STDERR_KEEP_BYTES = 4096;

export interface SshTransportOptions {
  logger?: Logger;
  connectTimeoutMs?: number;
  /** ServerAliveInterval — the keepalive that notices a dead link (§7.5). */
  keepAliveIntervalMs?: number;
  /** ControlMaster persistence; 0 disables multiplexing. */
  controlPersistMs?: number;
  /** Overrides the private control-socket directory (tests). */
  controlDir?: string;
}

/**
 * Resolve a private 0700 directory for the ControlMaster sockets, mirroring
 * `SSHPool`: a world-writable `/tmp` path would let another local user
 * pre-create or hijack the socket.
 */
function resolveControlDir(logger?: Logger): string {
  const candidates = [
    path.join(os.homedir() || '', '.ohmyagent', 'ssh'),
    path.join(os.tmpdir(), `ohmyagent-ssh-${process.getuid?.() ?? 'u'}`),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stats = statSync(dir);
      if ((stats.mode & 0o077) !== 0) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          logger?.debug({ dir }, '[bots] ssh control dir chmod failed');
        }
      }
      return dir;
    } catch (err) {
      logger?.debug({ err, dir }, '[bots] ssh control dir candidate failed');
    }
  }
  return os.tmpdir();
}

/** Characters that need no quoting on either remote shell. */
const SAFE_REMOTE_ARG = /^[A-Za-z0-9_\-.:/=@\\]+$/;

/**
 * Quote one argument for the worker's shell.
 *
 * Only the *runner* command line is ever assembled here — the prompt travels on
 * stdin, because a `|`, a `&&` or a Chinese quote in a prompt would otherwise
 * become a different command on the far side (§7.1). Paths are the only values
 * that normally need quotes.
 */
export function quoteRemoteArg(value: string, os: WorkerConfig['os']): string {
  if (value.length > 0 && SAFE_REMOTE_ARG.test(value)) return value;
  if (os === 'windows') {
    // Double quotes survive both cmd and PowerShell; embedded quotes are doubled
    // rather than escaped, which is the portable form.
    return `"${value.replace(/"/g, '""')}"`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface RemoteCommandInput {
  shell: string;
  runner: string;
  harness: string;
  cwd: string;
  os: WorkerConfig['os'];
  /**
   * `workers[].exec_shell` for an `exec` job: which interpreter the runner hands
   * the script to. Absent leaves the runner's own default (PowerShell).
   */
  execShell?: 'powershell' | 'bash';
  /** `worker_jobs.session_ref` of an earlier job — continue that conversation. */
  resume?: string;
  /** Job id: the runner names its state files after it. */
  jobId?: string;
  /** `workers[].state_dir` — where those state files go. */
  stateDir?: string;
  /** `workers[].elevated_root` — submit through the elevation bridge. */
  elevatedRoot?: string;
  /**
   * `workers[].workspace_roots` — repeated on the runner line so the far side
   * can repeat the boundary check on the *real* path (a junction can escape a
   * textual prefix check that cannot resolve it).
   */
  workspaceRoots?: readonly string[];
}

/**
 * The remote command line (§7.1, §7.2):
 *
 *   `<shell> <runner> --harness <h> --cwd <path> --json --prompt-file - [--resume <id>]`
 *
 * `--prompt-file -` + stdin is the invariant: the prompt is never interpolated
 * into this string, so nothing in it can be re-parsed as a second command.
 *
 * Two jobs use `--exec-file` instead of `--harness`: the exec adapter sends a
 * script (PowerShell by default, see `--exec-shell`), and an elevated one is
 * *forwarded* by the runner to the administrator bridge on the worker instead of
 * being spawned by it. Either way the payload stays on stdin — this line only
 * ever carries the job id and paths. `--exec-shell` names the interpreter for
 * that script (`workers[].exec_shell`), so the runner never has to guess from the
 * platform.
 */
export function buildRemoteCommand(input: RemoteCommandInput): string {
  const parts = [input.shell, input.runner];
  if (input.harness === 'exec') {
    parts.push('--exec-file', '-');
    if (input.execShell) parts.push('--exec-shell', input.execShell);
  } else {
    parts.push('--harness', input.harness, '--prompt-file', '-');
  }
  parts.push('--cwd', input.cwd, '--json');
  if (input.resume) parts.push('--resume', input.resume);
  if (input.jobId) parts.push('--job-id', input.jobId);
  if (input.stateDir) parts.push('--state-dir', input.stateDir);
  for (const root of input.workspaceRoots ?? []) parts.push('--workspace-root', root);
  if (input.elevatedRoot) parts.push('--elevated', input.elevatedRoot);
  return parts.map((part) => quoteRemoteArg(part, input.os)).join(' ');
}

/**
 * The probe line — read back what a job that outlived the phone actually did.
 *
 * One short command, no stdin, machine-readable stdout (`oma-runner --probe`
 * prints a single JSON object). Used by the boot recovery, never by a dispatch.
 */
export function buildJobProbeCommand(input: {
  shell: string;
  runner: string;
  os: WorkerConfig['os'];
  jobId: string;
  stateDir?: string;
  /** `<elevated_root>`: an elevated job is owned by the bridge, not by the state files. */
  elevatedRoot?: string;
}): string {
  const parts = [input.shell, input.runner, '--probe', '--json', '--job-id', input.jobId];
  if (input.stateDir) parts.push('--state-dir', input.stateDir);
  if (input.elevatedRoot) parts.push('--elevated', input.elevatedRoot);
  return parts.map((part) => quoteRemoteArg(part, input.os)).join(' ');
}

export class SshTransport implements WorkerTransport {
  private readonly logger?: Logger;
  private readonly connectTimeoutMs: number;
  private readonly keepAliveIntervalMs: number;
  private readonly controlPersistMs: number;
  private readonly controlDir: string;

  constructor(options: SshTransportOptions = {}) {
    this.logger = options.logger;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? 15_000;
    this.controlPersistMs = options.controlPersistMs ?? 120_000;
    this.controlDir = options.controlDir ?? resolveControlDir(options.logger);
  }

  /** Build the `ssh` argv for one target — exported shape via {@link buildSshArgs}. */
  buildArgs(target: SshTarget, command: string): string[] {
    return buildSshArgs(target, command, {
      controlDir: this.controlDir,
      connectTimeoutMs: this.connectTimeoutMs,
      keepAliveIntervalMs: this.keepAliveIntervalMs,
      controlPersistMs: this.controlPersistMs,
    });
  }

  run(request: WorkerTransportRequest): WorkerTransportRun {
    const args = this.buildArgs(request.target, request.command);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.error({ err, host: request.target.host }, '[bots] ssh spawn failed');
      return {
        pid: undefined,
        done: Promise.resolve({ exitCode: null, stderr: '', cancelled: false, error: message }),
        terminate: () => undefined,
      };
    }

    let stderrTail = '';
    let cancelled = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutBuffer = '';
    let stderrBuffer = '';

    const done = new Promise<WorkerTransportResult>((resolve) => {
      const settle = (result: WorkerTransportResult) => {
        if (settled) return;
        settled = true;
        if (killTimer !== undefined) clearTimeout(killTimer);
        resolve(result);
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) request.onStdoutLine?.(line);
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrBuffer += chunk;
        stderrTail = (stderrTail + chunk).slice(-STDERR_KEEP_BYTES);
        const lines = stderrBuffer.split('\n');
        stderrBuffer = lines.pop() ?? '';
        for (const line of lines) request.onStderrLine?.(line);
      });

      child.on('error', (err: Error) => {
        this.logger?.warn({ err, host: request.target.host }, '[bots] ssh process error');
        settle({ exitCode: null, stderr: stderrTail, cancelled, error: err.message });
      });

      child.on('close', (code: number | null) => {
        // Flush a trailing partial line: a harness that ends without a newline
        // still gets its last event parsed.
        if (stdoutBuffer.length > 0) request.onStdoutLine?.(stdoutBuffer);
        if (stderrBuffer.length > 0) request.onStderrLine?.(stderrBuffer);
        settle({ exitCode: code, stderr: stderrTail, cancelled });
      });

      // The prompt goes here and nowhere else, and closing stdin is what stops a
      // harness from waiting for interactive input forever (§7.2).
      child.stdin.on('error', () => {
        // EPIPE when the far side died first: the exit path reports the failure.
      });
      child.stdin.end(request.prompt);
    });

    return {
      pid: child.pid,
      done,
      terminate: (graceMs: number) => {
        cancelled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          this.logger?.debug({ host: request.target.host }, '[bots] SIGTERM failed');
        }
        if (killTimer === undefined) {
          killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL');
            } catch {
              // Already gone.
            }
          }, graceMs);
          killTimer.unref?.();
        }
      },
    };
  }
}

export interface SshArgsOptions {
  controlDir: string;
  connectTimeoutMs: number;
  keepAliveIntervalMs: number;
  controlPersistMs: number;
}

/** The `ssh` argv shared by the transport and its tests. */
export function buildSshArgs(
  target: SshTarget,
  command: string,
  options: SshArgsOptions,
): string[] {
  const args = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPath=${path.join(options.controlDir, 'cm-%r@%h:%p')}`,
    `-o`,
    `ControlPersist=${Math.ceil(options.controlPersistMs / 1000)}s`,
    '-o',
    `ConnectTimeout=${Math.ceil(options.connectTimeoutMs / 1000)}`,
    '-o',
    `StrictHostKeyChecking=${target.hostKeyChecking === 'strict' ? 'yes' : 'accept-new'}`,
    '-o',
    `ServerAliveInterval=${Math.ceil(options.keepAliveIntervalMs / 1000)}`,
    '-o',
    'ServerAliveCountMax=3',
    '-i',
    target.keyPath,
    '-p',
    String(target.port),
    `${target.user}@${target.host}`,
    command,
  ];
  return args;
}
