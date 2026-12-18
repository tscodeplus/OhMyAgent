/**
 * Reading back what a job did after the phone stopped listening (§7.5).
 *
 * A dispatch is a phone-side process watching a worker-side process. When the
 * phone loses that job — restart, crash, idle-TTL eviction, a `git`-deploy restart
 * — the *far* side is usually still fine: `oma-runner` keeps its child running and
 * keeps writing. Only the observer died.
 *
 * `oma-runner --probe --json` is that observer's replacement: one short command
 * that prints a single JSON line describing the job's state files. Deliberately a
 * separate module from the plane so the parsing — the part that must survive a
 * runner older or newer than this build — is unit-testable without a transport.
 */

/** What the worker says about one job. Every field is optional on the wire. */
export interface WorkerJobProbe {
  /** A state file exists at all. `false` means the job left no trace here. */
  found: boolean;
  /** The runner process is still alive (no terminal state written yet). */
  alive: boolean;
  pid: number | null;
  /** Epoch ms, as the worker wrote them. */
  startedAt: number | null;
  endedAt: number | null;
  /** The child's own exit code; `null` while running or when unknown. */
  exitCode: number | null;
  /** Last bytes of the runner's own copy of the output, for the wake and the row. */
  tail: string;
  /**
   * `running` | `success` | `error` | `lost`.
   *
   * `lost` is the one verdict this module derives rather than reads: state exists,
   * no terminal state was written, and the process is gone — the runner itself was
   * killed, so nobody knows whether the child finished.
   */
  state: 'running' | 'success' | 'error' | 'lost';
  /** Set by the plane: which worker answered. */
  workerId?: string;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Parse the probe's stdout.
 *
 * Scans for the **last** line that looks like the probe's object, because a
 * profile shell may print a banner before it (`OMA-PROBE`), and a newer runner may
 * print more than this build understands — the fields it does not know must be
 * ignored, never fatal.
 */
export function parseJobProbeOutput(lines: readonly string[]): WorkerJobProbe | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const text = lines[index]?.trim();
    if (!text || !text.startsWith('{') || !text.endsWith('}')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record.found !== 'boolean') continue;

    const found = record.found;
    if (!found) {
      return {
        found: false,
        alive: false,
        pid: null,
        startedAt: null,
        endedAt: null,
        exitCode: null,
        tail: '',
        state: 'lost',
      };
    }

    const alive = record.alive === true;
    const endedAt = asNumber(record.endedAt);
    const exitCode = asNumber(record.exitCode);
    const tail = typeof record.tail === 'string' ? record.tail : '';
    const state: WorkerJobProbe['state'] = alive
      ? 'running'
      : endedAt === null
        ? 'lost'
        : exitCode === 0
          ? 'success'
          : 'error';

    return {
      found: true,
      alive,
      pid: asNumber(record.pid),
      startedAt: asNumber(record.startedAt),
      endedAt,
      exitCode,
      tail,
      state,
    };
  }
  return undefined;
}
