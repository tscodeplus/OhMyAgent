import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyMediaKind,
  readMediaBuffer,
  resolveMediaPath,
} from '../../src/channel/media-source.js';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'media-source-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('classifyMediaKind', () => {
  it('classifies by lowercase extension', () => {
    expect(classifyMediaKind('a.PNG')).toBe('image');
    expect(classifyMediaKind('a.webm')).toBe('video');
    expect(classifyMediaKind('a.md')).toBe('file');
    expect(classifyMediaKind('noext')).toBe('file');
  });
});

describe('resolveMediaPath', () => {
  it('expands a leading tilde', () => {
    const result = resolveMediaPath('~/pics/a.png', []);
    expect(result).toEqual({
      ok: true,
      filePath: join(homedir(), 'pics/a.png'),
      fileName: 'a.png',
      kind: 'image',
    });
  });

  it('reports a denied pattern as tool text, quoting the raw argument', () => {
    const result = resolveMediaPath('/srv/secret.txt', ['*.txt']);
    expect(result).toEqual({ ok: false, error: 'Access denied: /srv/secret.txt' });
  });

  it('does not require the file to exist (the read step decides)', () => {
    expect(resolveMediaPath('/nonexistent/dir/x.mp4', []).ok).toBe(true);
  });
});

describe('readMediaBuffer', () => {
  it('reads the file bytes', async () => {
    const dir = await tempDir();
    const file = join(dir, 'x.bin');
    await writeFile(file, 'hello');

    const result = await readMediaBuffer(file);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.buffer.toString()).toBe('hello');
  });

  it('maps a missing file to the tool-facing message', async () => {
    const dir = await tempDir();
    expect(await readMediaBuffer(join(dir, 'missing.png'))).toEqual({
      ok: false,
      error: `File not found: ${join(dir, 'missing.png')}`,
    });
  });

  it('maps other read failures to the generic message', async () => {
    const dir = await tempDir();
    const result = await readMediaBuffer(dir); // a directory: EISDIR
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.startsWith('Error reading file: ')).toBe(true);
  });
});
