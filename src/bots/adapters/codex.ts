/**
 * `codex` adapter — verified CLI (§7.3): `codex exec --json -C <cwd> -`
 * (prompt on stdin), resume via `codex exec resume <id>`, JSONL on stdout.
 *
 * The `-` at the end is what keeps the prompt off the command line: §7.1's whole
 * argument for `--prompt-file -` is that a Chinese quote or a `&&` inside a
 * prompt must never become a second command.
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
} from './shared.js';

/**
 * One `codex exec --json` line.
 *
 * Both shapes seen in the wild are accepted: the envelope form
 * `{id, msg:{type, message|text}}` and the newer
 * `{type:'item.completed', item:{type, text}}`. Anything else is dropped —
 * `null`, never a throw.
 */
export function parseCodexLine(line: string): WorkerEvent | null {
  const record = parseJsonObject(line);
  if (!record) return null;
  const payload = asRecord(record.msg) ?? asRecord(record.item) ?? record;
  const type = stringField(payload, ['type']) ?? stringField(record, ['type']) ?? '';
  const text = eventText(record);

  switch (type) {
    case 'agent_message':
      return text ? { type: 'output', text } : null;
    case 'agent_reasoning':
    case 'reasoning':
      // Reasoning is a stage hint, not an answer: push it as progress so it
      // reaches the chat throttled (§16.4) instead of polluting the tail.
      return text ? { type: 'progress', text } : null;
    case 'task_started':
      return { type: 'progress', text: 'codex: task started' };
    case 'task_complete':
      return { type: 'final' };
    case 'error':
      return text ? { type: 'output', text } : null;
    default:
      break;
  }

  const sessionRef = findSessionRef(record);
  return sessionRef ? { type: 'session', sessionRef } : null;
}

export const codexAdapter: HarnessAdapter = {
  id: 'codex',
  buildArgv: ({ cwd, resume }) =>
    resume
      ? // `resume` takes the session id positionally and reuses the session's
        // recorded cwd, so `-C` has no place on this form.
        ['exec', 'resume', resume, '--json', '-']
      : ['exec', '--json', '-C', cwd, '-'],
  parseLine: parseCodexLine,
  supportsResume: true,
  extractSessionId: lastSessionRef,
  summarize: summarizeTail,
};
