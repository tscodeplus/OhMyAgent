/**
 * `dsh` adapter — `dsh --profile headless --json`, resume via `--session-id <id>`
 * (§7.3; the headless profile is the MVP form — the ACP upgrade in §14.2 keeps
 * this interface unchanged).
 *
 * Like `pi`, the stream layout is not pinned by the plan, so this uses the
 * generic parser: unknown event kinds are dropped rather than trusted.
 */

import type { HarnessAdapter, WorkerEvent } from '../types.js';
import { lastSessionRef, parseGenericEventLine, summarizeTail } from './shared.js';

export function parseDshLine(line: string): WorkerEvent | null {
  return parseGenericEventLine(line);
}

export const dshAdapter: HarnessAdapter = {
  id: 'dsh',
  buildArgv: ({ resume }) => [
    '--profile',
    'headless',
    '--json',
    ...(resume ? ['--session-id', resume] : []),
  ],
  parseLine: parseDshLine,
  supportsResume: true,
  extractSessionId: lastSessionRef,
  summarize: summarizeTail,
};
