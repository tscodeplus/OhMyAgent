/**
 * `claude` (Claude Code) adapter — verified CLI (§7.3):
 * `claude -p --output-format stream-json --verbose`, resume via `--resume <uuid>`.
 *
 * `--verbose` is not cosmetic: without it the CLI refuses to combine `-p` with
 * `stream-json`, and a job that never streams makes the 3 s progress throttle
 * deaf.
 */

import type { HarnessAdapter, WorkerEvent } from '../types.js';
import {
  asRecord,
  eventText,
  findSessionRef,
  lastSessionRef,
  parseJsonObject,
  stringField,
  summarizeTail,
  textFromValue,
} from './shared.js';

/**
 * One `stream-json` line.
 *
 * `system/init` announces the session uuid, `assistant` carries content blocks,
 * `result` closes the run. `user` lines are tool results — dropped on purpose,
 * because a 200-line file dump echoed back as a "user" event would drown the
 * chat; the raw line still reaches the spill file.
 */
export function parseClaudeLine(line: string): WorkerEvent | null {
  const record = parseJsonObject(line);
  if (!record) return null;
  const type = stringField(record, ['type']) ?? '';
  const subtype = stringField(record, ['subtype']) ?? '';
  const sessionRef = findSessionRef(record);

  if (type === 'system') {
    if (sessionRef) return { type: 'session', sessionRef };
    return subtype ? { type: 'progress', text: `claude: ${subtype}` } : null;
  }

  if (type === 'assistant') {
    const message = asRecord(record.message);
    // Prefer the joined text blocks: `message.content` may hold a tool_use block
    // whose `text` is absent, and concatenating them keeps multi-block replies
    // readable in the tail.
    const text = (message ? textFromValue(message.content) : undefined) ?? eventText(record);
    return text ? { type: 'output', text } : null;
  }

  if (type === 'result') {
    const text = eventText(record);
    return text ? { type: 'final', text } : { type: 'final' };
  }

  if (sessionRef) return { type: 'session', sessionRef };
  return null;
}

export const claudeAdapter: HarnessAdapter = {
  id: 'claude',
  // `cwd` is applied by the runner (`--cwd`), not by the harness argv: Claude
  // Code has no cwd flag, it inherits the process directory.
  buildArgv: ({ resume }) => [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...(resume ? ['--resume', resume] : []),
  ],
  parseLine: parseClaudeLine,
  supportsResume: true,
  extractSessionId: lastSessionRef,
  summarize: summarizeTail,
};
