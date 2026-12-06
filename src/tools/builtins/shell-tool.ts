import { spawn, spawnSync } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { Type } from 'typebox';
import { i18n } from '../../i18n/index.js';
import { describeExit } from './shell/exit-status.js';
import { limitOutputHeadTail } from './shell/limit-output.js';
import {
  DEFAULT_MAX_CALL_TIMEOUT_MS,
  formatTimeoutSeconds,
  MIN_CALL_TIMEOUT_MS,
  resolveCallTimeout,
} from './shell/timeout.js';
import type { AgentTool } from '../../pi-mono/agent/types.js';

export interface ShellToolOptions {
  timeoutMs?: number;
  maxOutputLength?: number;
  /**
   * Ceiling for a per-call `timeout_ms` (default 10 minutes, matching
   * `DEFAULT_TOOL_RUNTIME_MS`). A call may ask for less, never more.
   */
  maxCallTimeoutMs?: number;
  /**
   * Delay between SIGTERM and SIGKILL when a call is ended (default 5s).
   * Exposed so tests can exercise the escalation without waiting the real gap.
   */
  killGraceMs?: number;
}

/**
 * How many characters of each stream (stdout/stderr) are retained in memory:
 * up to `cap` at the head + `cap` at the tail. Everything in between is
 * discarded as it arrives instead of being buffered (the old exec-based
 * implementation buffered up to 10MB per stream before killing the process).
 */
const STREAM_RETAIN_CHARS = 512 * 1024;

/** Grace period between SIGTERM and SIGKILL on timeout/abort. */
const KILL_GRACE_MS = 5000;

/** Extra wait after SIGKILL before the call is settled even without 'close'. */
const KILL_SETTLE_SLACK_MS = 1_000;

/**
 * Bounded stream capture: retains the first and last `cap` characters and
 * counts everything in between as dropped. UTF-8 safe across chunk
 * boundaries via StringDecoder.
 */
class CappedStreamCapture {
  private decoder = new StringDecoder('utf8');
  private head = '';
  private headFull = false;
  private tail = '';
  /** Characters evicted from the retained window (never held in memory). */
  dropped = 0;

  push(chunk: Buffer): void {
    this.pushText(this.decoder.write(chunk));
  }

  /** Flush any pending multi-byte sequence at end of stream. */
  end(): void {
    this.pushText(this.decoder.end());
    // Free the decoder's internal state.
    this.decoder = new StringDecoder('utf8');
  }

  private pushText(text: string): void {
    if (!text) return;
    if (!this.headFull) {
      const space = STREAM_RETAIN_CHARS - this.head.length;
      if (text.length <= space) {
        this.head += text;
        return;
      }
      const headPart = text.slice(0, space);
      this.head += headPart;
      this.headFull = true;
      this.pushTail(text.slice(space));
      return;
    }
    this.pushTail(text);
  }

  private pushTail(text: string): void {
    const combined = this.tail + text;
    if (combined.length <= STREAM_RETAIN_CHARS) {
      this.tail = combined;
      return;
    }
    const overflow = combined.length - STREAM_RETAIN_CHARS;
    this.dropped += overflow;
    this.tail = combined.slice(overflow);
  }

  /** Assemble head + [dropped marker] + tail. */
  text(): string {
    if (!this.headFull) return this.head;
    if (this.dropped === 0) return this.head + this.tail;
    const marker =
      '\n' + i18n.t('tools-builtins:shell.streamTruncated', { count: this.dropped }) + '\n';
    return this.head + marker + this.tail;
  }
}

/** @deprecated Use `createShellToolDefinition` from `./shell/definition.js` instead. */
export function createShellTool(options: ShellToolOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 60000;
  const maxOutputLength = options.maxOutputLength ?? 12000;
  const maxCallTimeoutMs = options.maxCallTimeoutMs ?? DEFAULT_MAX_CALL_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;

  /**
   * Shape one output blob for the model. When the budget is exceeded the full
   * text rides along in `details` so the v4 layer can spill it to disk and hand
   * the model a path; the legacy path simply drops it.
   */
  const shapeOutput = (text: string) => {
    const limited = limitOutputHeadTail(text, maxOutputLength);
    return {
      text: limited.text,
      details: limited.truncated
        ? { truncated: true, omittedChars: limited.omittedChars, fullOutput: text }
        : undefined,
    };
  };

  return {
    name: 'shell',
    label: 'Shell',
    description:
      'Execute a shell command. For file ops, scripts, packages, system inspection. Prefer file_read for file access. ' +
      'Each call starts its own process and waits for it: for anything longer than a few minutes, start it in the ' +
      'background with its output redirected to a file (`nohup CMD > LOG 2>&1 < /dev/null &` on POSIX shells) and ' +
      'then read LOG — a backgrounded child that inherits the output pipe keeps the call open until `timeout_ms` expires.',
    parameters: Type.Object({
      command: Type.String({ description: 'The shell command to execute' }),
      description: Type.Optional(
        Type.String({
          description:
            'One line in the user\u2019s language describing what this command DOES, for a human reading a progress log or an approval card (e.g. "List the log files older than a week"). Never repeat the command itself or its arguments.',
        }),
      ),
      timeout_ms: Type.Optional(
        Type.Integer({
          minimum: MIN_CALL_TIMEOUT_MS,
          description: `How long this command may run, in milliseconds. Defaults to the configured ${timeoutMs}. Clamped to ${MIN_CALL_TIMEOUT_MS}..${maxCallTimeoutMs}.`,
        }),
      ),
    }),
    execute: async (
      _toolCallId: string,
      params: { command: string; description?: string; timeout_ms?: number },
      signal?: AbortSignal,
    ) => {
      const call = resolveCallTimeout(params.timeout_ms, timeoutMs, maxCallTimeoutMs);
      const callTimeoutMs = call.ms;
      return new Promise<any>((resolve) => {
        let settled = false;

        const stdout = new CappedStreamCapture();
        const stderr = new CappedStreamCapture();

        let timedOut = false;
        let aborted = false;

        /** Timeout actually applied — the number the model never used to see. */
        const limitSeconds = formatTimeoutSeconds(callTimeoutMs);

        const timedOutResult = () => {
          let text = i18n.t('tools-builtins:shell.timedOut', { seconds: limitSeconds });
          // Say so when the request was overridden: otherwise the model has to
          // infer from a timeout it did not choose that its own number was cut.
          if (call.clamped && call.requestedMs !== undefined) {
            text +=
              ' ' +
              i18n.t('tools-builtins:shell.timeoutClamped', {
                requested: formatTimeoutSeconds(call.requestedMs),
                applied: limitSeconds,
              });
          }
          return { content: [{ type: 'text' as const, text }], isError: true };
        };
        // `/stop` is not a timeout and must not claim a duration.
        const cancelledResult = () => ({
          content: [{ type: 'text' as const, text: i18n.t('tools-builtins:shell.cancelled') }],
          isError: true,
        });
        /** Whichever end condition applies — aborts and timeouts share the kill path. */
        const endedResult = () => (timedOut ? timedOutResult() : cancelledResult());

        // Already aborted before spawn → fail fast without spawning a child.
        if (signal?.aborted) {
          return resolve(cancelledResult());
        }

        // detached (POSIX) gives the child its own process group so we can
        // kill shell + grandchildren together — killing only the shell leaves
        // grandchildren holding the stdio pipes and 'close' never fires.
        const child = spawn(params.command, {
          shell: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        /** Kill the whole process tree (shell + grandchildren). */
        const killTree = (sig: NodeJS.Signals) => {
          if (process.platform === 'win32') {
            // On Windows `shell: true` only makes cmd.exe the parent: killing it
            // leaves the real command (a grandchild) alive and holding the
            // stdio pipes, so 'close' never fires and abort/timeout would hang
            // until the exec timeout. taskkill /T walks the tree. It must finish
            // BEFORE the shell is killed — killing cmd.exe first orphans the
            // grandchild and taskkill then finds nothing — and the async
            // spawn would race the kill, so block on spawnSync here.
            if (child.pid) {
              try {
                spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
                  stdio: 'ignore',
                });
              } catch {
                // taskkill unavailable — fall back to killing the shell itself.
              }
            }
            try {
              child.kill(sig);
            } catch {
              // Process already gone.
            }
            return;
          }
          try {
            if (child.pid) process.kill(-child.pid, sig);
          } catch {
            // Process group already gone.
            child.kill(sig);
          }
        };

        child.stdout!.on('data', (chunk: Buffer) => stdout.push(chunk));
        child.stderr!.on('data', (chunk: Buffer) => stderr.push(chunk));

        // Escalate to SIGKILL only *after* a SIGTERM went unanswered. Arming
        // this at spawn (as it once was) SIGKILLs every healthy command that
        // outlives the grace period — a 6-minute build died at 5s with a
        // non-zero exit and no diagnostic. Only the call timeout, an abort or a
        // spawn error may end a process that is still working.
        let killTimer: NodeJS.Timeout | undefined;
        let settleTimer: NodeJS.Timeout | undefined;
        const escalateToSigkill = () => {
          if (killTimer) return;
          killTimer = setTimeout(() => killTree('SIGKILL'), killGraceMs);
          killTimer.unref?.();
          // Safety net: 'close' only fires once every holder of the stdio pipes
          // is gone. On Windows the taskkill fallback above deliberately kills
          // nothing but cmd.exe, so a grandchild can keep the pipes and the call
          // would sit here until the exec timeout even after `/stop`. A kill
          // request must always settle the turn.
          settleTimer = setTimeout(() => {
            stdout.end();
            stderr.end();
            finish(endedResult());
          }, killGraceMs + KILL_SETTLE_SLACK_MS);
          settleTimer.unref?.();
        };
        const timeoutTimer = setTimeout(() => {
          timedOut = true;
          killTree('SIGTERM');
          escalateToSigkill();
        }, callTimeoutMs);
        timeoutTimer.unref?.();

        // Track explicit aborts (/stop) so we can report them like timeouts:
        // killing the tree makes 'close' fire promptly (M2).
        const onAbort = () => {
          aborted = true;
          killTree('SIGTERM');
          escalateToSigkill();
        };
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }

        const finish = (result: any) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          clearTimeout(killTimer);
          clearTimeout(settleTimer);
          // A late abort on a shared run-level signal must not fire killTree
          // against an already-reaped child.
          signal?.removeEventListener('abort', onAbort);
          resolve(result);
        };

        child.on('error', (err: Error) => {
          // Spawn failures (e.g. shell not found) emit 'error' WITHOUT 'close'
          // when the child was never started, so settle here directly. For
          // rare mid-run errors the process is best-effort killed so it cannot
          // outlive the settled promise.
          killTree('SIGKILL');
          finish({
            content: [
              {
                type: 'text',
                text: i18n.t('tools-builtins:shell.error', { message: err.message }),
              },
            ],
            isError: true,
          });
        });

        child.on('close', (code, sig) => {
          stdout.end();
          stderr.end();

          // Aborted or failing commands must surface as an error so the agent
          // loop's failure tracking (tool-cycle guard) can see it.
          if (timedOut || aborted) {
            finish(endedResult());
            return;
          }
          if (code !== 0) {
            const rawOutput =
              [stdout.text(), stderr.text()].filter(Boolean).join('\n') || describeExit(code, sig);
            const shaped = shapeOutput(rawOutput);
            finish({
              content: [
                {
                  type: 'text',
                  text: i18n.t('tools-builtins:shell.error', { message: shaped.text }),
                },
              ],
              isError: true,
              details: shaped.details,
            });
            return;
          }

          const rawOutput =
            stdout.text() || stderr.text() || i18n.t('tools-builtins:shell.noOutput');
          const shaped = shapeOutput(rawOutput);
          finish({
            content: [{ type: 'text', text: shaped.text }],
            isError: false,
            details: shaped.details,
          });
        });
      });
    },
  } as AgentTool<any>;
}
