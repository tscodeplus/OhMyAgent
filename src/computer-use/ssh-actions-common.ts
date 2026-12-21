// src/computer-use/ssh-actions-common.ts
//
// Shared helpers for the per-platform action modules. The modules were born
// as SSH-only (ssh-actions-linux.ts / ssh-actions-darwin.ts / ssh-actions-win32.ts)
// but every one of their functions depends on nothing more than an
// `exec(cmd, {timeoutMs})` — so the same code drives both the remote (SSHPool)
// and the local accessibility providers (local-linux / local-darwin, which
// run the very same commands through child_process).

import { exec, spawn } from 'node:child_process';
import type { ActionResult } from './types.js';

/**
 * Optional witness/effect fields a remote action script may return alongside
 * `ok`/`error`. All additive and optional: older scripts simply omit them and
 * the gateway treats absence as "not reported", never as a verified effect.
 * Mirrors the same-named ActionResult fields (see types.ts).
 */
export type ActionResultMeta = Pick<
  ActionResult,
  | 'mechanism'
  | 'focusStolen'
  | 'foregroundRestored'
  | 'foregroundRetained'
  | 'verified'
  | 'observedChanges'
  | 'retryable'
  | 'suggestion'
  | 'retryAfterMs'
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extract known witness/effect fields from a parsed script JSON object.
 * Unknown or mistyped fields are ignored so a newer remote script can emit
 * meta without breaking an older gateway. Returns `{}` when nothing known is
 * present, so callers can spread the result unconditionally.
 */
export function extractActionMeta(parsed: unknown): ActionResultMeta {
  if (!isRecord(parsed)) return {};
  const meta: ActionResultMeta = {};
  if (typeof parsed.mechanism === 'string' && parsed.mechanism) {
    meta.mechanism = parsed.mechanism;
  }
  if (typeof parsed.suggestion === 'string' && parsed.suggestion) {
    meta.suggestion = parsed.suggestion;
  }
  if (typeof parsed.focusStolen === 'boolean') meta.focusStolen = parsed.focusStolen;
  if (typeof parsed.foregroundRestored === 'boolean') {
    meta.foregroundRestored = parsed.foregroundRestored;
  }
  if (typeof parsed.foregroundRetained === 'boolean') {
    meta.foregroundRetained = parsed.foregroundRetained;
  }
  if (typeof parsed.verified === 'boolean') meta.verified = parsed.verified;
  if (typeof parsed.retryable === 'boolean') meta.retryable = parsed.retryable;
  if (typeof parsed.retryAfterMs === 'number' && isFinite(parsed.retryAfterMs)) {
    meta.retryAfterMs = parsed.retryAfterMs;
  }
  if (isRecord(parsed.observedChanges)) {
    meta.observedChanges = parsed.observedChanges;
  }
  return meta;
}

/**
 * Stable recovery hints for well-known accessibility error codes shared by
 * the Linux AT-SPI, macOS AX and Windows SSH action layers. Returns `{}` for
 * codes without a tested, safe suggestion. Script/provider-provided meta
 * always overrides these defaults at the call site. Codes whose error message
 * already carries full recovery guidance (e.g. macOS API_DISABLED) are
 * intentionally absent to avoid repeating the same text.
 */
export function errorRecoveryForCode(code: string | undefined): ActionResultMeta {
  switch (code) {
    case 'STALE':
    case 'ELEMENT_STALE_TREE':
    case 'ELEMENT_NOT_FOUND':
      return {
        retryable: true,
        suggestion:
          'The target element is stale or no longer in the accessibility tree; refresh the snapshot (view_screen), re-resolve the element, and retry.',
      };
    case 'NO_ACTION':
    case 'ELEMENT_NO_ACTION':
      return {
        retryable: false,
        suggestion:
          'The element exposes no performable accessibility action; retry with a coordinate click or a different element.',
      };
    case 'USER_ACTIVE':
      return {
        retryable: true,
        retryAfterMs: 1000,
        suggestion: 'The user is actively using the computer; wait for input to settle and retry.',
      };
    case 'FOCUS_BLOCKED':
      return {
        retryable: true,
        suggestion:
          'Windows refused the foreground activation (foreground lock). Click the target window first, use a coordinate click (physical route), or keep the target window in front and retry.',
      };
    case 'NO_DBUS':
    case 'PYATSPI_MISSING':
    case 'DBUS_FAIL':
      return {
        retryable: false,
        suggestion:
          'The Linux AT-SPI accessibility bus is unavailable; ensure pyatspi and the desktop accessibility service are running, or use coordinate fallback.',
      };
    default:
      return {};
  }
}

/** Result of a single command run (mirrors SSHPool's ExecResult shape). */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Options for one command run. `stdin` is written to the remote/local
 * process before it is closed, which lets a long script (the Windows one-shot
 * UIA script is ~40KB) travel in one invocation instead of being materialized
 * through several chunked write commands.
 */
export interface ExecOptions {
  timeoutMs?: number;
  stdin?: string;
}

/**
 * Minimal command runner consumed by the per-platform action modules.
 * SSHPool satisfies it structurally; `createLocalExecRunner()` produces the
 * local equivalent.
 */
export interface ExecRunner {
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
}

/**
 * Local command runner backed by child_process.exec.
 *
 * Semantics mirror SSHPool.exec: the command runs through the POSIX shell
 * (the action modules already shell-escape every argument via
 * quoteShellArg), a non-zero exit code rejects (like SSHExitError), and
 * timeoutMs kills the process. maxBuffer is raised to 64MB so screenshot
 * base64 (multi-MB) survives.
 *
 * `display` optionally prepends `DISPLAY=<value>` to every command — needed
 * on Linux when OhMyAgent runs outside a desktop session (systemd, SSH)
 * where DISPLAY is not exported; defaulting to ':0' covers the common case.
 */
export function createLocalExecRunner(options?: {
  display?: string;
  maxBufferBytes?: number;
}): ExecRunner {
  const displayPrefix = options?.display ? `DISPLAY=${options.display} ` : '';
  const maxBuffer = options?.maxBufferBytes ?? 64 * 1024 * 1024;
  return {
    exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
      if (opts?.stdin === undefined) {
        return new Promise((resolve, reject) => {
          exec(
            displayPrefix + command,
            { timeout: opts?.timeoutMs, maxBuffer },
            (err, stdout, stderr) => {
              if (err) {
                const cause = err as Error & { code?: number | string; killed?: boolean };
                const reason = cause.killed
                  ? `timed out after ${opts?.timeoutMs ?? 0}ms`
                  : cause.code !== undefined
                    ? `exit code ${cause.code}`
                    : cause.message;
                const detail = (stderr || stdout || '').trim();
                reject(new Error(`local exec failed (${reason})${detail ? `: ${detail}` : ''}`));
                return;
              }
              resolve({ stdout, stderr, exitCode: 0 });
            },
          );
        });
      }
      // stdin path: exec() cannot feed a child, so spawn through the shell
      // with the same command semantics (timeout kill, buffered output).
      return new Promise((resolve, reject) => {
        const child = spawn(displayPrefix + command, { shell: true });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const timer = opts.timeoutMs
          ? setTimeout(() => {
              timedOut = true;
              child.kill('SIGTERM');
            }, opts.timeoutMs)
          : undefined;
        const settle = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          fn();
        };
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on('error', (err) => {
          settle(() => reject(new Error(`local exec failed: ${err.message}`)));
        });
        child.on('close', (code) => {
          settle(() => {
            if (timedOut) {
              reject(new Error(`local exec failed (timed out after ${opts.timeoutMs ?? 0}ms)`));
              return;
            }
            if (code === 0) {
              resolve({ stdout, stderr, exitCode: 0 });
              return;
            }
            const detail = (stderr || stdout || '').trim();
            reject(
              new Error(
                `local exec failed (exit code ${code ?? -1})${detail ? `: ${detail}` : ''}`,
              ),
            );
          });
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(opts.stdin);
      });
    },
  };
}

/**
 * Wrap a string in single quotes for safe use as one shell argument.
 * Embedded single quotes become '\'' so the argument cannot break out of
 * the quoting (prevents command injection over SSH).
 */
/**
 * Wrap a runner so an action can report how many process starts / round trips
 * it needed (`ActionResult.platformCalls`, A7). The wrapper is transparent.
 */
export function createCountingExecRunner(base: ExecRunner): {
  runner: ExecRunner;
  calls: () => number;
} {
  let calls = 0;
  const runner: ExecRunner & { base: ExecRunner } = {
    // The wrapped runner, so a caller can key shared state (the resident AX
    // helper) on the transport instead of on this per-action wrapper.
    base,
    exec(command: string, opts?: { timeoutMs?: number }): Promise<ExecResult> {
      calls += 1;
      return base.exec(command, opts);
    },
  };
  return {
    runner,
    calls: () => calls,
  };
}

export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// Sectioned commands
// ---------------------------------------------------------------------------

const SECTION_BEGIN = '__OMA_SECTION_BEGIN__';
const SECTION_END = '__OMA_SECTION_END__';
/** Marker prefixes of a sectioned command's stdout (exported for callers/tests that parse raw output). */
export const SECTION_MARKERS = { begin: SECTION_BEGIN, end: SECTION_END } as const;
const SECTION_ID_RE = /^[A-Za-z0-9_-]+$/;

/** One command inside a sectioned shell invocation. */
export interface SectionSpec {
  id: string;
  command: string;
}

/** Captured stdout and exit status of one section. */
export interface SectionOutput {
  stdout: string;
  exitCode: number;
}

/**
 * Compose several shell commands into ONE invocation, delimiting each
 * command's output with fixed markers and recording its exit status. This is
 * how an SSH action batches the commands that must run in order (probe, act,
 * read back) without paying one SSH round trip per command. Every command
 * runs even when an earlier one fails, so the caller always sees all
 * sections; stdout/stderr of a section are merged.
 */
export function buildSectionedCommand(sections: SectionSpec[]): string {
  return sections
    .map((section) => {
      if (!SECTION_ID_RE.test(section.id)) {
        throw new Error(`Invalid section id: '${section.id}'`);
      }
      return (
        `printf '%s\\n' '${SECTION_BEGIN}${section.id}'; ` +
        `( ${section.command} ) 2>&1; ` +
        `printf '%s\\n' '${SECTION_END}${section.id}:'$?`
      );
    })
    .join('; ');
}

/** Parse a sectioned command's stdout into per-section results. */
export function parseSectionOutput(stdout: string): Map<string, SectionOutput> {
  const out = new Map<string, SectionOutput>();
  let current: { id: string; lines: string[] } | undefined;
  for (const line of stdout.split('\n')) {
    if (line.startsWith(SECTION_BEGIN)) {
      current = { id: line.slice(SECTION_BEGIN.length).trim(), lines: [] };
      continue;
    }
    if (line.startsWith(SECTION_END)) {
      const rest = line.slice(SECTION_END.length);
      const sep = rest.lastIndexOf(':');
      const id = sep === -1 ? rest : rest.slice(0, sep);
      const rc = sep === -1 ? 0 : parseInt(rest.slice(sep + 1), 10);
      if (current && current.id === id) {
        out.set(id, {
          stdout: current.lines.join('\n'),
          exitCode: Number.isNaN(rc) ? 0 : rc,
        });
      }
      current = undefined;
      continue;
    }
    if (current) current.lines.push(line);
  }
  return out;
}

/** Run several commands in one runner invocation and return their sections. */
export async function runSectionedCommand(
  runner: ExecRunner,
  sections: SectionSpec[],
  opts?: ExecOptions,
): Promise<Map<string, SectionOutput>> {
  const result = await runner.exec(buildSectionedCommand(sections), opts);
  return parseSectionOutput(result.stdout);
}

// ---------------------------------------------------------------------------
// User-activity guard
// ---------------------------------------------------------------------------

/** Default user-activity threshold (ms) when the device config sets none. */
export const DEFAULT_USER_ACTIVE_MS = 3000;
/** Default bounded wait (ms) for the user to go idle before input injection. */
export const DEFAULT_USER_ACTIVE_WAIT_MS = 2000;
/** Default poll interval of the bounded wait. */
export const USER_ACTIVE_POLL_MS = 500;

/**
 * Tolerance (ms) when matching an OS idle sample against the time since the
 * agent's own injection. Covers event latency (the OS timestamps the event
 * after we mark the call) and coarse idle probes (whole-second counters).
 */
export const SELF_INJECTION_SKEW_MS = 500;

/**
 * Per-provider record of the last input the agent injected. The OS idle probe
 * cannot distinguish our synthesized event from the user's, so without this a
 * chain of physical actions blocks itself on its own previous injection.
 *
 * One instance per provider (never module-global): two devices or sessions
 * must not hide each other's user activity. `reset()` on lease release/stop
 * keeps a reused provider from carrying a stale mark into a new session.
 */
export class InjectionClock {
  private lastAt?: number;

  /** Record an injection that the OS idle counter is about to see. */
  mark(at: number = Date.now()): void {
    this.lastAt = at;
  }

  reset(): void {
    this.lastAt = undefined;
  }

  get lastInjectionAt(): number | undefined {
    return this.lastAt;
  }

  /**
   * Idle time with the agent's own injections excluded. The last input event
   * belongs to us when its age matches the time since our injection (within
   * SELF_INJECTION_SKEW_MS); it is then reported as unknown so the guard never
   * blocks on it. A much fresher event is real user input after our injection
   * and is kept, and an older one predates the injection (the user's) and is
   * kept too.
   */
  effectiveIdleMs(idleMs: number | undefined, now: number = Date.now()): number | undefined {
    if (idleMs === undefined || this.lastAt === undefined) return idleMs;
    const sinceInjection = now - this.lastAt;
    // A mark in the future (clock step) is not evidence: keep the raw sample.
    if (sinceInjection < 0) return idleMs;
    if (
      idleMs >= sinceInjection - SELF_INJECTION_SKEW_MS &&
      idleMs <= sinceInjection + SELF_INJECTION_SKEW_MS
    ) {
      return undefined;
    }
    return idleMs;
  }
}

/** Per-action guard values resolved by the host (see Action in types.ts). */
export interface UserActivityOptions {
  userActiveMs?: number;
  userActiveWaitMs?: number;
  force?: boolean;
  /** Poll interval for the bounded wait (tests use a short one). */
  pollMs?: number;
  /** Provider-owned record of our own injections (self-activity exclusion). */
  injectionClock?: InjectionClock;
}

export interface UserActivityResult {
  ok: boolean;
  error?: string;
}

/**
 * Bounded wait for the user to go idle before injecting input. One
 * implementation shared by the macOS and Linux guards so their semantics
 * cannot drift:
 * - threshold = userActiveMs ?? 3000; 0 disables the gate entirely;
 * - an unknown idle time never blocks (a failed probe is not evidence);
 * - force skips both the wait and the refusal (policy already approved it);
 * - otherwise wait up to userActiveWaitMs (default 2000) and only then refuse.
 *
 * `initial` reuses an idle sample the caller already read (one probe less);
 * passing `{ idleMs: undefined }` means "already sampled, unknown".
 */
export async function waitForUserIdle(
  sampleIdleMs: () => Promise<number | undefined>,
  options: UserActivityOptions = {},
  initial?: { idleMs?: number },
): Promise<UserActivityResult> {
  if (options.force) return { ok: true };
  const thresholdMs = options.userActiveMs ?? DEFAULT_USER_ACTIVE_MS;
  if (thresholdMs <= 0) return { ok: true };
  const clock = options.injectionClock;
  // A sample attributed to our own injection becomes "unknown", which the
  // guard never treats as activity.
  const effective = (raw: number | undefined): number | undefined =>
    clock ? clock.effectiveIdleMs(raw) : raw;
  let idleMs = effective(initial ? initial.idleMs : await sampleIdleMs());
  const userIsActive = (): boolean => idleMs !== undefined && idleMs < thresholdMs;
  const deadline = Date.now() + (options.userActiveWaitMs ?? DEFAULT_USER_ACTIVE_WAIT_MS);
  while (userIsActive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? USER_ACTIVE_POLL_MS));
    idleMs = effective(await sampleIdleMs());
  }
  if (userIsActive()) {
    return { ok: false, error: 'User is actively using the computer; retry later' };
  }
  return { ok: true };
}

/**
 * Truncate stdout that exceeds 12000 characters, appending a note about the
 * original length.  This is intentionally *not* applied to screenshot base64
 * data which must remain intact.
 */
export function truncateStdout(stdout: string): string {
  if (stdout.length > 12000) {
    return stdout.slice(0, 12000) + `...(truncated, ${stdout.length} chars)`;
  }
  return stdout;
}
