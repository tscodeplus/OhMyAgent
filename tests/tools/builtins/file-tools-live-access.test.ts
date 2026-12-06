/**
 * `tools.fileRead.allowedRoots` / `deniedPatterns` are live.
 *
 * Both tools outlive the config object they were built with (`config = newConfig`
 * on every hot reload replaces it, closures keep the old one), so a root added in
 * Settings was applied by the policy layer (pathPolicy, approvalGate) and still
 * refused by the tool's own inline check — the two halves of one decision
 * disagreeing until a restart. `resolveAccess` / `getConfig` re-read the rules on
 * every call.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileReadTool } from '../../../src/tools/builtins/file-read-tool.js';
import { createFileSearchTool } from '../../../src/tools/builtins/file-search-tool.js';
import type { AppConfig } from '../../../src/app/types.js';

let rootA: string;
let rootB: string;

beforeAll(async () => {
  rootA = await mkdtemp(join(tmpdir(), 'oma-live-access-a-'));
  rootB = await mkdtemp(join(tmpdir(), 'oma-live-access-b-'));
  await writeFile(join(rootA, 'a.txt'), 'from A', 'utf-8');
  await writeFile(join(rootB, 'b.txt'), 'from B', 'utf-8');
});

afterAll(async () => {
  await rm(rootA, { recursive: true, force: true });
  await rm(rootB, { recursive: true, force: true });
});

function readText(result: { content?: Array<{ text?: string }> }): string {
  return (result.content ?? []).map((part) => part.text ?? '').join('');
}

/** The denial message, in whichever locale the test runner loaded. */
function isDenied(result: unknown): boolean {
  return /access denied/i.test(readText(result as never));
}

/** Only `tools.fileRead` matters to these tools. */
function configWith(allowedRoots: string[], deniedPatterns: string[] = []): AppConfig {
  return { tools: { fileRead: { allowedRoots, deniedPatterns } } } as unknown as AppConfig;
}

describe('file_read access rules follow a config reload', () => {
  it('allows a root that was added after the tool was created', async () => {
    let config = configWith([rootA]);
    const tool = createFileReadTool({ config, getConfig: () => config } as never);

    const before = await tool.execute('c1', { path: join(rootB, 'b.txt') } as never, {} as never);
    expect(isDenied(before)).toBe(true);

    // A settings save: the same live getter now reports the new root.
    config = configWith([rootA, rootB]);
    const after = await tool.execute('c2', { path: join(rootB, 'b.txt') } as never, {} as never);
    expect(readText(after as never)).toContain('from B');
  });

  it('honours a deny pattern added after the tool was created', async () => {
    let config = configWith([rootA]);
    const tool = createFileReadTool({ config, getConfig: () => config } as never);

    const allowed = await tool.execute('c1', { path: join(rootA, 'a.txt') } as never, {} as never);
    expect(readText(allowed as never)).toContain('from A');

    config = configWith([rootA], ['*.txt']);
    const denied = await tool.execute('c2', { path: join(rootA, 'a.txt') } as never, {} as never);
    expect(isDenied(denied)).toBe(true);
  });
});

describe('file_search access rules follow a config reload', () => {
  it('searches a root that was added after the tool was created', async () => {
    let allowed = [rootA];
    const tool = createFileSearchTool({ resolveAccess: () => ({ allowedRoots: allowed }) });

    const before = await tool.execute('c1', {
      directory: rootB,
      pattern: '*.txt',
    } as never as never);
    expect(isDenied(before)).toBe(true);

    allowed = [rootA, rootB];
    const after = await tool.execute('c2', {
      directory: rootB,
      pattern: '*.txt',
    } as never as never);
    expect(readText(after as never)).toContain('b.txt');
  });
});
