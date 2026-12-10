/**
 * `pi` adapter — verified CLI (§7.3): `pi -p --mode json`, resume via
 * `--session-id <id>` / `--continue`.
 *
 * The event shapes are not pinned by the plan, so the parser is the generic one:
 * a `type` that names a session, a result or a tool call is mapped onto our four
 * kinds, and any other object carrying text is treated as output.
 */

import type { HarnessAdapter, WorkerEvent } from '../types.js';
import { lastSessionRef, parseGenericEventLine, summarizeTail } from './shared.js';

export function parsePiLine(line: string): WorkerEvent | null {
  return parseGenericEventLine(line);
}

export const piAdapter: HarnessAdapter = {
  id: 'pi',
  buildArgv: ({ resume }) => ['-p', '--mode', 'json', ...(resume ? ['--session-id', resume] : [])],
  parseLine: parsePiLine,
  supportsResume: true,
  extractSessionId: lastSessionRef,
  summarize: summarizeTail,
};
