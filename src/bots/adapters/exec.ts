/**
 * `exec` adapter — one PowerShell script, not an agent (§7.4).
 *
 * The other four adapters drive a CLI that reasons about a task. This one runs a
 * script that was already decided on: `msiexec /i vendor.msi /qn`, `winget
 * upgrade --id X --silent`, `Get-Service | …`. Two jobs want that and neither
 * wants an agent in the middle — a documented install command, and the elevated
 * half of one (an agent CLI has no way to acquire a token it does not already
 * have, so \"install it system-wide\" cannot be expressed as a codex prompt).
 *
 * Three properties follow from being an exec rather than a harness:
 *
 *  - **the script travels on stdin**, like a prompt: `oma-runner --exec-file -`
 *    reads it and hands `powershell -EncodedCommand <base64>` the bytes, so a
 *    quote, `$` or newline in the script can never become a second command (§7.1);
 *  - **every stdout line is output**, because there is no event stream to parse —
 *    the tail *is* the command's answer;
 *  - **it cannot resume**: there is no conversation, so `session_ref` is refused
 *    by the plane rather than silently ignored.
 */

import type { HarnessAdapter, WorkerEvent } from '../types.js';
import { summarizeTail } from './shared.js';

/** Longest single stdout line kept as output — an installer can print a wall of text. */
const MAX_LINE_CHARS = 2_000;

/**
 * One stdout line → one output event.
 *
 * JSON-looking lines are printed as-is (`parseJsonObject` would drop the braces
 * and the model would lose a field boundary); an empty line is `null` so the tail
 * does not collapse into blank space.
 */
export function parseExecLine(line: string): WorkerEvent | null {
  const text = line.replace(/\r$/, '');
  if (text.trim().length === 0) return null;
  return {
    type: 'output',
    text: text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text,
  };
}

export const execAdapter: HarnessAdapter = {
  id: 'exec',
  // The audit mirror of the far side's argv (§7.4). The script itself is NOT part
  // of it: it travels on stdin, exactly like a prompt, so the logged argv stays a
  // constant and a log file cannot leak a command containing a secret.
  buildArgv: () => ['--exec-file', '-'],
  parseLine: parseExecLine,
  supportsResume: false,
  extractSessionId: () => undefined,
  summarize: summarizeTail,
};
