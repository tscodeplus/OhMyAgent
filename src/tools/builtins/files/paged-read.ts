// ---------------------------------------------------------------------------
// Paged file reads — line-range reads that work on files of any size
//
// The single-shot read used to reject anything over MAX_FILE_SIZE (100k
// characters) with a dead end: a spilled 3MB shell log was reachable only by
// `grep`, whose own output is capped, so the model could not get at the tail of
// any large artifact it had just produced. `offset`/`limit` turn that dead end
// into "read the part you need", which is also what makes the shell spill
// (`[Full output: <path>]`) actually usable.
//
// The budget is characters, matching MAX_FILE_SIZE and the shell output caps —
// one unit across every read/write tool, and UTF-8 bytes >= chars so a
// character budget can never read more bytes than it says.
// ---------------------------------------------------------------------------

import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { i18n } from '../../../i18n/index.js';

/** Characters one read may return, paged or not. */
export const MAX_READ_CHARS = 100_000;

export interface PagedReadOptions {
  /** 1-based line to start from. Omitted = line 1. */
  offset?: number;
  /** Maximum number of lines to return. Omitted = until EOF or the char budget. */
  limit?: number;
}

export interface PagedReadResult {
  /** File content for the requested range, with a position marker when partial. */
  text: string;
  startLine: number;
  /** Last line included; `startLine - 1` when the range was empty. */
  endLine: number;
  /** True when more lines follow `endLine` — the text already carries the marker. */
  truncated: boolean;
}

/** True when the caller asked for a sub-range (and the size pre-check must be skipped). */
export function isPagedRead(options: PagedReadOptions | undefined): boolean {
  return options?.offset !== undefined || options?.limit !== undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Read `[offset, offset + limit)` lines of `filePath`.
 *
 * Streams: an offset deep into a multi-GB file never loads the whole thing, and
 * the char budget stops a `limit` of 1e6 from filling memory. The file handle is
 * opened first (not the path) so the file cannot be swapped between an earlier
 * size check and this read.
 */
export async function readFilePaged(
  filePath: string,
  options: PagedReadOptions = {},
): Promise<PagedReadResult> {
  const offset = positiveInt(options.offset) ?? 1;
  const limit = positiveInt(options.limit);

  const handle = await open(filePath, 'r');
  const lines: string[] = [];
  let chars = 0;
  /** Set when a loop break proves at least one more line exists (it was read, not kept). */
  let more = false;
  /** Set when the kept line itself was cut: paging cannot reach its remainder. */
  let longLine: { line: number; chars: number } | undefined;
  let lineNo = 0;
  let stream: ReturnType<typeof handle.createReadStream> | undefined;
  let reader: ReturnType<typeof createInterface> | undefined;

  try {
    // `autoClose: false` keeps one owner of the fd: the stream never closes it
    // behind the finally block, so a successful read cannot surface a second
    // close as EBADF on the error path.
    stream = handle.createReadStream({ encoding: 'utf8', autoClose: false });
    reader = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      lineNo++;
      if (lineNo < offset) continue;
      // Both breaks happen *after* a line we chose not to keep, so "there is
      // more" is proven rather than assumed — a marker on the exact EOF would
      // send the model to an empty page.
      if (limit !== undefined && lines.length >= limit) {
        more = true;
        break;
      }
      if (chars + line.length + 1 > MAX_READ_CHARS) {
        // A single line longer than the whole budget (minified bundle, one-line
        // JSON) must not make `offset=1` return nothing: keep its head so every
        // call makes progress. The dropped remainder is *not* reachable by
        // paging, so it gets its own notice rather than the "more lines" one —
        // otherwise the model believes offset=N+1 continues where it stopped.
        if (lines.length === 0) {
          lines.push(line.slice(0, MAX_READ_CHARS));
          chars = MAX_READ_CHARS;
          longLine = { line: lineNo, chars: line.length };
        }
        more = true;
        break;
      }
      lines.push(line);
      chars += line.length + 1;
    }
  } finally {
    reader?.close();
    stream?.destroy();
    await handle.close();
  }

  const endLine = lines.length > 0 ? offset + lines.length - 1 : offset - 1;
  let text = lines.join('\n');
  if (lines.length === 0) {
    // Empty *and* past-EOF look identical otherwise: the model gets "" and
    // cannot tell an empty file from a bad offset, so it retries blindly.
    text = i18n.t('tools-builtins:fileRead.pastEnd', { offset });
  } else if (longLine) {
    text +=
      '\n\n' +
      i18n.t('tools-builtins:fileRead.longLine', {
        line: longLine.line,
        chars: longLine.chars,
        limit: MAX_READ_CHARS,
      });
  } else if (more) {
    text +=
      '\n\n' +
      i18n.t('tools-builtins:fileRead.moreLines', {
        start: offset,
        end: endLine,
        next: endLine + 1,
      });
  } else if (offset > 1 && lines.length > 0) {
    text += '\n\n' + i18n.t('tools-builtins:fileRead.rangeFrom', { start: offset, end: endLine });
  }

  return { text, startLine: offset, endLine, truncated: more };
}
