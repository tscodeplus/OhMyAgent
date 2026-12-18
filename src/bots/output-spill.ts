/**
 * Output shaping for one worker job (§10 "输出巨大", §16.4, §16.5).
 *
 * `worker_jobs` never holds the whole output: the row keeps the first and the
 * last 8 KB (the model's and the card's view), and the rest — if there is a rest
 * — goes to `data/worker-output/<jobId>.log`, which `worker_output` pages.
 *
 * Head **and** tail for the same reason the shell tool keeps both: the head says
 * what ran, the tail says how it ended, and a build log's verdict is always in
 * the tail.
 *
 * The file is opened lazily, at the moment output passes the head window, and
 * from byte 0 — a spill that started at the overflow point would be a log whose
 * beginning nobody can page back. `max_output_bytes` caps the file (8 MB by
 * default) so a runaway compiler cannot fill the phone's disk.
 */

import { mkdirSync, createWriteStream, type WriteStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';

/** First 8 KB kept in `worker_jobs.output_head`. */
export const OUTPUT_HEAD_CHARS = 8 * 1024;
/** Last 8 KB kept in `worker_jobs.output_tail`. */
export const OUTPUT_TAIL_CHARS = 8 * 1024;
/** Default page size for `worker_output` / `GET /api/bots/jobs/:id/output`. */
export const DEFAULT_PAGE_BYTES = 8 * 1024;

export interface OutputSpillOptions {
  jobId: string;
  /** Directory receiving `<jobId>.log` — `data/worker-output` in practice. */
  dir: string;
  /** `policy.max_output_bytes`: the file stops growing here. */
  maxBytes: number;
}

export class OutputSpill {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private stream: WriteStream | undefined;
  private opened = false;
  private capped = false;
  private failure: string | undefined;
  private headBuffer = '';
  private tailBuffer = '';
  private buffered: string[] = [];
  private bufferedChars = 0;
  private fileBytes = 0;
  private totalChars = 0;

  constructor(options: OutputSpillOptions) {
    this.filePath = path.join(options.dir, `${options.jobId}.log`);
    this.maxBytes = options.maxBytes;
  }

  /**
   * The file output is being appended to. Readable while the job runs, which
   * is what gives `worker_output` live pages instead of an empty answer.
   */
  get currentPath(): string {
    return this.filePath;
  }

  append(chunk: string): void {
    if (chunk.length === 0) return;
    this.totalChars += chunk.length;

    if (this.headBuffer.length < OUTPUT_HEAD_CHARS) {
      this.headBuffer += chunk.slice(0, OUTPUT_HEAD_CHARS - this.headBuffer.length);
    }
    this.tailBuffer += chunk;
    if (this.tailBuffer.length > OUTPUT_TAIL_CHARS) {
      this.tailBuffer = this.tailBuffer.slice(-OUTPUT_TAIL_CHARS);
    }

    if (this.opened) {
      this.writeToFile(chunk);
      return;
    }
    if (this.failure) return;
    this.buffered.push(chunk);
    this.bufferedChars += chunk.length;
    if (this.bufferedChars <= OUTPUT_HEAD_CHARS) return;
    this.openFile();
    if (!this.opened) {
      this.buffered = [];
      return;
    }
    for (const pending of this.buffered) this.writeToFile(pending);
    this.buffered = [];
  }

  get head(): string {
    return this.headBuffer;
  }

  get tail(): string {
    return this.tailBuffer;
  }

  /** Characters seen so far (the row's head/tail are character-capped). */
  get chars(): number {
    return this.totalChars;
  }

  /** True once the file hit `maxBytes` and further output was dropped. */
  get truncated(): boolean {
    return this.capped;
  }

  /** Path of the spill file, or `undefined` while the output fit in the row. */
  get spillPath(): string | undefined {
    return this.opened ? this.filePath : undefined;
  }

  /** Set when the spill could not be written; the job still finishes. */
  get error(): string | undefined {
    return this.failure;
  }

  /** Close the file. Safe to call when nothing was spilled. */
  async flush(): Promise<void> {
    const stream = this.stream;
    this.stream = undefined;
    if (!stream) return;
    await new Promise<void>((resolve) => {
      stream.end(() => resolve());
      stream.on('error', () => resolve());
    });
  }

  private openFile(): void {
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.stream = createWriteStream(this.filePath, { flags: 'w' });
      this.stream.on('error', (err: Error) => {
        // A failed spill costs the pageable log, never the job: the row still
        // gets head + tail.
        this.failure = err.message;
        this.capped = true;
        this.stream = undefined;
        this.opened = false;
      });
      this.opened = true;
    } catch (err) {
      this.failure = err instanceof Error ? err.message : String(err);
      this.capped = true;
    }
  }

  private writeToFile(chunk: string): void {
    const stream = this.stream;
    if (!stream || this.capped) return;
    const room = this.maxBytes - this.fileBytes;
    if (room <= 0) {
      this.capped = true;
      return;
    }
    const bytes = Buffer.byteLength(chunk, 'utf8');
    if (bytes > room) {
      stream.write(chunk.slice(0, Math.max(0, room)));
      this.fileBytes = this.maxBytes;
      this.capped = true;
      return;
    }
    stream.write(chunk);
    this.fileBytes += bytes;
  }
}

export interface OutputPage {
  text: string;
  /** Byte offset this page starts at. */
  offset: number;
  /** Offset to ask for next; `totalBytes` at EOF. */
  nextOffset: number;
  totalBytes: number;
  eof: boolean;
}

/**
 * Read `limit` bytes of the spill file starting at `offset`.
 *
 * A page boundary can split a multi-byte character; the decoder then renders a
 * replacement character at the seam. That is deliberate — the alternative is
 * scanning backwards for a character start on every page request, and the cost
 * of the artefact is one glyph in a log viewer.
 */
export async function readSpillPage(
  filePath: string,
  offset: number,
  limit: number,
): Promise<OutputPage> {
  const info = await stat(filePath);
  const totalBytes = info.size;
  const start = Math.max(0, Math.min(Math.trunc(offset), totalBytes));
  const size = Math.max(1, Math.trunc(limit));
  if (start >= totalBytes) {
    return { text: '', offset: start, nextOffset: totalBytes, totalBytes, eof: true };
  }
  const length = Math.min(size, totalBytes - start);
  const buffer = Buffer.alloc(length);
  const handle = await open(filePath, 'r');
  try {
    await handle.read(buffer, 0, length, start);
  } finally {
    await handle.close();
  }
  const nextOffset = start + length;
  return {
    text: buffer.toString('utf8'),
    offset: start,
    nextOffset,
    totalBytes,
    eof: nextOffset >= totalBytes,
  };
}

/**
 * Page a string that has no spill file (a short job, or a rejected row): the row's
 * head + tail are all there is, and paging them keeps `worker_output`'s contract
 * uniform for the caller.
 */
export function pageText(text: string, offset: number, limit: number): OutputPage {
  const buffer = Buffer.from(text, 'utf8');
  const totalBytes = buffer.length;
  const start = Math.max(0, Math.min(Math.trunc(offset), totalBytes));
  const size = Math.max(1, Math.trunc(limit));
  if (start >= totalBytes) {
    return { text: '', offset: start, nextOffset: totalBytes, totalBytes, eof: true };
  }
  const end = Math.min(start + size, totalBytes);
  return {
    text: buffer.subarray(start, end).toString('utf8'),
    offset: start,
    nextOffset: end,
    totalBytes,
    eof: end >= totalBytes,
  };
}
