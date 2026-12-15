// src/computer-use/ssh-actions-common.ts
//
// Shared helpers for the per-platform action modules. The modules were born
// as SSH-only (ssh-actions-linux.ts / ssh-actions-darwin.ts / ssh-actions-win32.ts)
// but every one of their functions depends on nothing more than an
// `exec(cmd, {timeoutMs})` — so the same code drives both the remote (SSHPool)
// and the local accessibility providers (local-linux / local-darwin, which
// run the very same commands through child_process).

import { exec } from 'node:child_process';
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
  | 'verified'
  | 'observedChanges'
  | 'retryable'
  | 'suggestion'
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
  if (typeof parsed.verified === 'boolean') meta.verified = parsed.verified;
  if (typeof parsed.retryable === 'boolean') meta.retryable = parsed.retryable;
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
        suggestion: 'The user is actively using the computer; wait for input to settle and retry.',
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
 * Minimal command runner consumed by the per-platform action modules.
 * SSHPool satisfies it structurally; `createLocalExecRunner()` produces the
 * local equivalent.
 */
export interface ExecRunner {
  exec(command: string, opts?: { timeoutMs?: number }): Promise<ExecResult>;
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
    exec(command: string, opts?: { timeoutMs?: number }): Promise<ExecResult> {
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
