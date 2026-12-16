/**
 * One-line digest of a tool call, for the activity strip and history tool rows.
 *
 * A trace row is a sentence about what the agent did ("read
 * chat-stream-hub.ts", "ran pnpm test"), not a JSON dump: the arguments are
 * still available one click away (the tool card), while the row has to stay
 * readable at 12px next to ten others. So each known tool names the single
 * argument a human would have written down, and anything unknown falls back to
 * its first string argument — that is what an MCP or newly added tool usually
 * means by "the thing this call is about".
 */

/** Longest digest rendered in a row before it is ellipsized. */
const MAX_LABEL_CHARS = 80;

/** Argument names that carry the subject of a call, in order of preference. */
const LABEL_KEYS = [
  'command',
  'cmd',
  'path',
  'file_path',
  'filePath',
  'query',
  'pattern',
  'url',
  'prompt',
  'title',
  'name',
] as const;

function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_LABEL_CHARS ? `${oneLine.slice(0, MAX_LABEL_CHARS - 1)}…` : oneLine;
}

/**
 * Tools whose call *is* a task: the model's `title` names it, and the prompt
 * behind it is the body, not the subject of the row. Without this preference a
 * `worker_run` trace row reads as an anonymous tool called with a long prompt.
 */
const TITLE_FIRST_TOOLS = new Set(['worker_run', 'worker_exec']);

export function describeToolCall(name: string, args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;

  if (TITLE_FIRST_TOOLS.has(name)) {
    const title = record.title;
    if (typeof title === 'string' && title.trim()) return clip(title);
  }

  for (const key of LABEL_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return clip(value);
    if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
      return clip(value.join(' '));
    }
  }
  // Unknown shape: the first non-empty string value is the best guess at what
  // this call is about, and beats printing `{"a":1,"b":2}` in a one-line row.
  for (const value of Object.values(record)) {
    if (typeof value === 'string' && value.trim()) return clip(value);
  }
  return '';
}

/** Short duration for a row: `0.4s`, `12.4s`, `2m10s`. */
export function formatToolDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}
