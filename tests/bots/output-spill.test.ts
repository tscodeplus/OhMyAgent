/**
 * Output retention for one job (§10, §16.5).
 *
 * The row keeps head + tail; everything else is a file. The two behaviours worth
 * pinning are (a) the file is **complete** — it starts at byte 0, otherwise the
 * beginning of a long build log is unrecoverable — and (b) the file stops at
 * `max_output_bytes`, so a runaway compiler cannot fill the phone.
 */

import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  OUTPUT_HEAD_CHARS,
  OutputSpill,
  pageText,
  readSpillPage,
} from '../../src/bots/output-spill';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'oma-worker-output-'));
  dirs.push(dir);
  return dir;
}

function makeSpill(options: { maxBytes?: number } = {}): { spill: OutputSpill; dir: string } {
  const dir = tempDir();
  return {
    dir,
    spill: new OutputSpill({ jobId: 'job_test', dir, maxBytes: options.maxBytes ?? 8_388_608 }),
  };
}

describe('OutputSpill', () => {
  it('keeps short output entirely in the row and writes no file', async () => {
    const { spill } = makeSpill();
    spill.append('hello\n');
    spill.append('world\n');
    await spill.flush();

    expect(spill.chars).toBe(12);
    expect(spill.head).toBe('hello\nworld\n');
    expect(spill.tail).toBe('hello\nworld\n');
    expect(spill.spillPath).toBeUndefined();
  });

  it('writes a complete file once output passes the head window', async () => {
    const { spill } = makeSpill();
    const first = 'a'.repeat(OUTPUT_HEAD_CHARS);
    spill.append(first);
    spill.append('middle\n');
    spill.append('tail\n');
    await spill.flush();

    const spillPath = spill.spillPath;
    expect(spillPath).toBeDefined();
    const onDisk = readFileSync(spillPath!, 'utf8');
    expect(onDisk.startsWith(first)).toBe(true);
    expect(onDisk.endsWith('middle\ntail\n')).toBe(true);
    expect(onDisk.length).toBe(spill.chars);
  });

  it('caps the head and slides the tail', () => {
    const { spill } = makeSpill();
    spill.append('h'.repeat(OUTPUT_HEAD_CHARS + 100));
    spill.append('t'.repeat(OUTPUT_HEAD_CHARS + 100));

    expect(spill.head.length).toBe(OUTPUT_HEAD_CHARS);
    expect(spill.tail.length).toBe(OUTPUT_HEAD_CHARS);
    expect(spill.tail.endsWith('t')).toBe(true);
  });

  it('stops writing at max_output_bytes and reports truncation', async () => {
    const { spill } = makeSpill({ maxBytes: 64 });
    spill.append('x'.repeat(OUTPUT_HEAD_CHARS + 10));
    spill.append('y'.repeat(200));
    await spill.flush();

    expect(spill.truncated).toBe(true);
    const onDisk = readFileSync(spill.spillPath!, 'utf8');
    expect(onDisk.length).toBe(64);
  });

  it('degrades to head + tail when the directory cannot be created', async () => {
    const parent = tempDir();
    // A regular file where the spill directory's parent should be: `mkdir -p`
    // fails with ENOTDIR on every platform.
    const blocker = path.join(parent, 'blocker');
    writeFileSync(blocker, 'x');
    const spill = new OutputSpill({
      jobId: 'job_bad',
      dir: path.join(blocker, 'worker-output'),
      maxBytes: 1_024,
    });

    spill.append('a'.repeat(OUTPUT_HEAD_CHARS + 10));
    await spill.flush();

    // No spill file, but the row still holds what happened and the job lives on.
    expect(spill.spillPath).toBeUndefined();
    expect(spill.error).toBeDefined();
    expect(spill.head.length).toBe(OUTPUT_HEAD_CHARS);
    expect(spill.tail.length).toBeGreaterThan(0);
  });
});

describe('readSpillPage', () => {
  it('pages the file by byte offset', async () => {
    const { spill } = makeSpill();
    spill.append(`${'a'.repeat(OUTPUT_HEAD_CHARS)}0123456789`);
    await spill.flush();
    const file = spill.spillPath!;

    const first = await readSpillPage(file, 0, 10);
    expect(first.text).toBe('a'.repeat(10));
    expect(first.offset).toBe(0);
    expect(first.nextOffset).toBe(10);
    expect(first.eof).toBe(false);

    const next = await readSpillPage(file, first.nextOffset, 10);
    expect(next.text).toBe('a'.repeat(10));
    expect(next.nextOffset).toBe(20);

    const atEnd = await readSpillPage(file, first.totalBytes, 10);
    expect(atEnd.text).toBe('');
    expect(atEnd.eof).toBe(true);
  });

  it('clamps an offset past the end instead of throwing', async () => {
    const { spill } = makeSpill();
    spill.append('a'.repeat(OUTPUT_HEAD_CHARS + 1));
    await spill.flush();
    const page = await readSpillPage(spill.spillPath!, 999_999, 10);
    expect(page.text).toBe('');
    expect(page.eof).toBe(true);
  });
});

describe('pageText', () => {
  it('pages a string with the same contract as the file', () => {
    const page = pageText('abcdef', 2, 3);
    expect(page.text).toBe('cde');
    expect(page.offset).toBe(2);
    expect(page.nextOffset).toBe(5);
    expect(page.totalBytes).toBe(6);
    expect(page.eof).toBe(false);

    const rest = pageText('abcdef', page.nextOffset, 3);
    expect(rest.text).toBe('f');
    expect(rest.eof).toBe(true);
  });

  it('treats a zero limit as one byte rather than returning nothing', () => {
    expect(pageText('abcdef', 0, 0).text).toBe('a');
  });
});
