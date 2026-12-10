import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { upsertEnvFile } from '../../src/app/subscription/env-file.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'oma-env-file-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('upsertEnvFile', () => {
  it('updates existing keys in place and appends missing ones', () => {
    const dir = tempDir();
    const envPath = path.join(dir, '.env');
    writeFileSync(
      envPath,
      '# keep me\nOTHER=one\nGOOGLE_AI_ULTRA_CLIENT_ID=old\n\nTAIL=two\n',
      'utf-8',
    );

    const previous = process.env.OMA_ENV_TEST_APPENDED;
    try {
      upsertEnvFile(envPath, {
        GOOGLE_AI_ULTRA_CLIENT_ID: 'new-id',
        OMA_ENV_TEST_APPENDED: 'appended',
      });

      const content = readFileSync(envPath, 'utf-8');
      expect(content).toContain('# keep me');
      expect(content).toContain('OTHER=one');
      expect(content).toContain('TAIL=two');
      expect(content).toContain('GOOGLE_AI_ULTRA_CLIENT_ID=new-id');
      expect(content).not.toContain('GOOGLE_AI_ULTRA_CLIENT_ID=old');
      expect(content).toContain('OMA_ENV_TEST_APPENDED=appended');
      expect(content.endsWith('\n')).toBe(true);
      expect(process.env.OMA_ENV_TEST_APPENDED).toBe('appended');
    } finally {
      if (previous === undefined) delete process.env.OMA_ENV_TEST_APPENDED;
      else process.env.OMA_ENV_TEST_APPENDED = previous;
    }
  });

  it('collapses duplicate declarations and preserves CRLF files', () => {
    const dir = tempDir();
    const envPath = path.join(dir, '.env');
    writeFileSync(
      envPath,
      'A=1\r\nOMA_ENV_TEST_DUPE=one\r\nB=2\r\nOMA_ENV_TEST_DUPE=two\r\n',
      'utf-8',
    );

    const previous = process.env.OMA_ENV_TEST_DUPE;
    try {
      upsertEnvFile(envPath, { OMA_ENV_TEST_DUPE: 'three' });
      const content = readFileSync(envPath, 'utf-8');
      expect(content.match(/OMA_ENV_TEST_DUPE=/g)).toHaveLength(1);
      expect(content).toContain('OMA_ENV_TEST_DUPE=three');
      expect(content).toContain('\r\n');
    } finally {
      if (previous === undefined) delete process.env.OMA_ENV_TEST_DUPE;
      else process.env.OMA_ENV_TEST_DUPE = previous;
    }
  });

  it('quotes values with spaces and rejects newlines', () => {
    const dir = tempDir();
    const envPath = path.join(dir, '.env');

    const previous = process.env.OMA_ENV_TEST_QUOTED;
    try {
      upsertEnvFile(envPath, { OMA_ENV_TEST_QUOTED: 'hello world' });
      expect(readFileSync(envPath, 'utf-8')).toContain('OMA_ENV_TEST_QUOTED="hello world"');
    } finally {
      if (previous === undefined) delete process.env.OMA_ENV_TEST_QUOTED;
      else process.env.OMA_ENV_TEST_QUOTED = previous;
    }

    expect(() => upsertEnvFile(envPath, { OMA_ENV_TEST_BAD: 'a\nb' })).toThrow(/newlines/);
  });
});
