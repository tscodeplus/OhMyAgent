/**
 * `file_read` paging.
 *
 * The whole-file read still rejects anything over 100k characters, but with a
 * way forward: `offset`/`limit` turn "file too large" from a dead end into the
 * only way to reach into a spilled shell log — including files past the size
 * ceiling that the gateway itself wrote.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readFilePaged,
  isPagedRead,
  MAX_READ_CHARS,
} from '../../../src/tools/builtins/files/paged-read.js';
import { createFileReadTool } from '../../../src/tools/builtins/file-read-tool.js';

let dir: string;
let numberedPath: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oma-paged-read-'));
  numberedPath = join(dir, 'numbered.txt');
  // 500 lines: "<line number>"
  await writeFile(
    numberedPath,
    Array.from({ length: 500 }, (_, i) => String(i + 1)).join('\n'),
    'utf-8',
  );
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('isPagedRead', () => {
  it('is true only when a range was requested', () => {
    expect(isPagedRead(undefined)).toBe(false);
    expect(isPagedRead({})).toBe(false);
    expect(isPagedRead({ offset: 1 })).toBe(true);
    expect(isPagedRead({ limit: 10 })).toBe(true);
  });
});

describe('readFilePaged', () => {
  it('reads the whole file without a range', async () => {
    const result = await readFilePaged(numberedPath);
    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(500);
    expect(result.truncated).toBe(false);
    expect(result.text.split('\n')).toHaveLength(500);
    // No position marker when the caller asked for everything.
    expect(result.text).not.toContain('offset=');
  });

  it('reads a 1-based range and reports where it stopped', async () => {
    const result = await readFilePaged(numberedPath, { offset: 10, limit: 5 });
    expect(result.text.split('\n')[0]).toBe('10');
    expect(result.startLine).toBe(10);
    expect(result.endLine).toBe(14);
    expect(result.truncated).toBe(true);
    // The marker names the next page, so the model can continue without guessing.
    expect(result.text).toContain('offset=15');
  });

  it('does not claim there is more when the range ends at EOF', async () => {
    const result = await readFilePaged(numberedPath, { offset: 496, limit: 5 });
    expect(result.endLine).toBe(500);
    expect(result.truncated).toBe(false);
    expect(result.text).not.toContain('continue');
  });

  it('reads past the 100k whole-file ceiling', async () => {
    const bigPath = join(dir, 'big.txt');
    // 200 lines × ~1000 chars = ~200k chars: rejected whole, readable in pages.
    await writeFile(
      bigPath,
      Array.from({ length: 200 }, () => 'x'.repeat(1000)).join('\n'),
      'utf-8',
    );

    const whole = await readFilePaged(bigPath);
    expect(whole.text.length).toBeLessThanOrEqual(MAX_READ_CHARS + 400); // + marker
    expect(whole.truncated).toBe(true);

    const page = await readFilePaged(bigPath, { offset: 191, limit: 10 });
    expect(page.endLine).toBe(200);
    expect(page.truncated).toBe(false);
    expect(page.text).toContain('x'.repeat(1000));
  });

  it('returns the head of a single line bigger than the whole budget', async () => {
    const oneLinePath = join(dir, 'one-line.json');
    // Minified JSON / bundle: one line, no newline anywhere.
    await writeFile(oneLinePath, 'x'.repeat(MAX_READ_CHARS + 5_000), 'utf-8');

    const result = await readFilePaged(oneLinePath, { limit: 50 });
    // Without the progress rule this returns only a marker and offset=1 forever.
    expect(result.text.length).toBeGreaterThan(1_000);
    expect(result.truncated).toBe(true);
    // The remainder of that line is NOT reachable by paging, and the model must
    // be told so — an "offset=2" marker would read as "continue where you left off".
    expect(result.text).toMatch(/longLine|characters|字符/);
    expect(result.text).not.toMatch(/offset=2/);
  });

  it('explains a past-EOF range instead of returning an empty string', async () => {
    const result = await readFilePaged(numberedPath, { offset: 10_000, limit: 10 });
    // "" is indistinguishable from an empty file — the model would retry blind.
    expect(result.text).toMatch(/10000/);
    expect(result.text).toMatch(/ended before|就结束了/);
    expect(result.endLine).toBe(9_999);
  });

  it('treats a non-positive offset or limit as absent', async () => {
    const result = await readFilePaged(numberedPath, { offset: 0, limit: -5 });
    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(500);
  });
});

describe('file_read tool paging', () => {
  it('reads a range and keeps the permission checks', async () => {
    const tool = createFileReadTool({ allowedRoots: [dir] });
    const result = await tool.execute('call-1', { path: numberedPath, offset: 2, limit: 2 });
    expect((result.content as any[])[0].text.split('\n')[0]).toBe('2');
  });

  it('still refuses a path outside the allowed roots, paged or not', async () => {
    const tool = createFileReadTool({ allowedRoots: [join(dir, 'nowhere')] });
    const result = await tool.execute('call-1', { path: numberedPath, offset: 1, limit: 1 });
    const text = (result.content as any[]).map((b) => b.text ?? '').join('');
    expect(text).not.toContain('1');
    expect(text).toMatch(/denied|拒绝/i);
  });
});
