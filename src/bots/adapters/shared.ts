/**
 * Parsing helpers shared by the four harness adapters.
 *
 * The four CLIs describe their JSON event streams differently and the plan's
 * §7.3 table only pins their **argv** — so every parser here is deliberately
 * shape-tolerant: it looks for the handful of keys all four use
 * (`type`, `message.text`, `session_id`, content-block arrays) and returns
 * `null` for everything else. A newer CLI adding an event kind must cost us a
 * missing `progress` line, never a dead job.
 */

import type { WorkerEvent } from '../types.js';

/** Depth cap for {@link findSessionRef} — streams nest at most a few levels. */
const SESSION_SEARCH_DEPTH = 4;

/** Keys that carry a harness conversation id in at least one of the four CLIs. */
const SESSION_KEYS = [
  'session_id',
  'sessionId',
  'conversation_id',
  'conversationId',
  'thread_id',
  'threadId',
] as const;

/** Shortest tail handed to the result card when the caller asks for a summary. */
const SUMMARY_MAX_CHARS = 600;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Parse one stdout line as a JSON object; anything else (prose, blank, array) is `undefined`. */
export function parseJsonObject(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

/** First string value among `keys` on `record`. */
export function stringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/**
 * Text of a message payload.
 *
 * Handles the three shapes seen in practice: a bare string, an Anthropic-style
 * content-block array (`[{type:'text',text}]`), and a `{text}` object.
 */
export function textFromValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value) {
      const text = textFromValue(entry);
      if (text) parts.push(text);
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
  }
  const record = asRecord(value);
  if (!record) return undefined;
  return stringField(record, ['text', 'content', 'message', 'delta']);
}

/**
 * Message text of one event object: `msg.message` (codex), `message.content`
 * (claude), a top-level `text`, or a `result` line's `result` field.
 */
export function eventText(record: Record<string, unknown>): string | undefined {
  const nested = asRecord(record.msg) ?? asRecord(record.item) ?? asRecord(record.message);
  if (nested) {
    const fromNested = stringField(nested, ['message', 'text', 'content', 'delta']);
    if (fromNested) return fromNested;
    const fromBlocks = textFromValue(nested.content);
    if (fromBlocks) return fromBlocks;
  }
  return stringField(record, ['text', 'message', 'result']) ?? textFromValue(record.content);
}

/**
 * Find a conversation id anywhere in an event object (bounded walk).
 *
 * Harnesses disagree on where it lives — a `session_configured` event in one,
 * `system/init` in another, the `result` line in a third — so the adapters ask
 * this instead of each hard-coding a path.
 */
export function findSessionRef(value: unknown, depth = SESSION_SEARCH_DEPTH): string | undefined {
  if (depth <= 0) return undefined;
  const record = asRecord(value);
  if (!record) return undefined;
  const direct = stringField(record, SESSION_KEYS);
  if (direct) return direct;
  for (const nested of Object.values(record)) {
    if (typeof nested !== 'object' || nested === null) continue;
    const found = findSessionRef(nested, depth - 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * Last conversation id among the parsed events — what `worker_jobs.session_ref`
 * stores so a follow-up job can resume (§7.3). A stream that renames the id
 * mid-run keeps the newest one, which is the one `--resume` needs.
 */
export function lastSessionRef(events: readonly WorkerEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ref = events[i]?.sessionRef;
    if (ref) return ref;
  }
  return undefined;
}

/** Last non-empty lines of `tail`, capped — the card's "conclusion" (§16.4). */
export function summarizeTail(tail: string, maxLines = 5): string {
  const lines = tail
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return '';
  const text = lines.slice(-maxLines).join('\n');
  return text.length > SUMMARY_MAX_CHARS ? text.slice(text.length - SUMMARY_MAX_CHARS) : text;
}

/**
 * Shape-tolerant parser for the two harnesses whose stream layout the plan does
 * not pin down (`pi` / `dsh`): map `type` strings onto our four event kinds and
 * fall back to "this object mentions a session id" / "this object has text".
 */
export function parseGenericEventLine(line: string): WorkerEvent | null {
  const record = parseJsonObject(line);
  if (!record) return null;
  const nested = asRecord(record.msg) ?? asRecord(record.item) ?? asRecord(record.event);
  const type = (
    stringField(record, ['type', 'event', 'kind']) ??
    (nested ? stringField(nested, ['type', 'event', 'kind']) : undefined) ??
    ''
  ).toLowerCase();
  const sessionRef = findSessionRef(record);
  const text = eventText(record);

  if (type.includes('session') && sessionRef) return { type: 'session', sessionRef };
  if (type === 'progress' || type === 'status' || type.includes('tool')) {
    return text ? { type: 'progress', text } : null;
  }
  if (type === 'result' || type === 'final' || type === 'done' || type.includes('complete')) {
    return text ? { type: 'final', text } : { type: 'final' };
  }
  if (text) return { type: 'output', text };
  if (sessionRef) return { type: 'session', sessionRef };
  return null;
}
