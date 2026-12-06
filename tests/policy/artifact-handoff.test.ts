// ---------------------------------------------------------------------------
// Artifact handoff: every path the gateway hands the model must be readable
//
// This is the regression guard for a bug class, not a single bug. The gateway
// writes files (offload spills, compressed tool results, channel attachments)
// and tells the model to `file_read` the absolute path it just printed. The path
// policy is deny-by-default, so each of those roots has to be injected into the
// read roots — and the offload root was missing for a long time with nothing but
// a stale comment claiming otherwise.
//
// The test walks `resolveArtifactRoots` (the one list of producers) and asserts:
//   1. each registered root is readable through the policy the gateway builds;
//   2. a real file produced there opens with `file_read`;
//   3. read-only roots stay read-only (the gateway writes, the model reads).
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveArtifactRoots } from '../../src/policy/artifact-roots.js';
import { buildPathPolicyConfig } from '../../src/app/composers/policy-services.js';
import { PathAccessPolicyImpl } from '../../src/policy/path-policy.js';
import { OffloadStore, resolveOffloadBaseDir } from '../../src/runtime-artifacts/offload-store.js';
import { createFileReadTool } from '../../src/tools/builtins/file-read-tool.js';
import type { AppConfig } from '../../src/app/types.js';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'oma-handoff-'));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * Minimal config slice: this test is about artifact roots, not tool policy.
 *
 * The allowed root is a sibling directory on purpose — if the artifacts happened
 * to sit *inside* it, every assertion below would pass without the injection and
 * the test would guard nothing.
 */
const allowedRoot = () => join(tmpRoot, 'workspace');

function makeConfig(overrides: { offloading?: boolean; cacheDir?: string } = {}): AppConfig {
  return {
    // offload root = <tmpRoot>/db/offload — outside `workspace`.
    database: { path: join(tmpRoot, 'db', 'app.db') },
    memory: {
      offloading: overrides.offloading === false ? { enabled: false } : { enabled: true },
    },
    multimodal: overrides.cacheDir ? { attachments: { cacheDir: overrides.cacheDir } } : {},
    policy: { path: { readRoots: [allowedRoot()], writeRoots: [], deniedPatterns: [] } },
    tools: {
      fileRead: { allowedRoots: [allowedRoot()], deniedPatterns: [] },
      shellExecMode: 'balanced',
      shellApprovalWhitelist: [],
    },
  } as unknown as AppConfig;
}

const scope = { readRoots: [], writeRoots: [], deniedPatterns: [] } as never;

/** Same policy the gateway builds, queried the way the tool layer queries it. */
function policyFor(config: AppConfig) {
  const policy = new PathAccessPolicyImpl(buildPathPolicyConfig(config));
  return {
    canRead: (p: string) => policy.check({ path: p, operation: 'read', scope }).allowed,
    canWrite: (p: string) => policy.check({ path: p, operation: 'write', scope }).allowed,
  };
}

describe('artifact roots are handed to the model', () => {
  it('registers the offload root and keeps it read-only', async () => {
    const config = makeConfig({ cacheDir: join(tmpRoot, 'media') });
    const roots = resolveArtifactRoots(config);

    // Adding a producer without registering it is the bug this catches.
    expect(roots.map((r) => r.id).sort()).toEqual(['media-cache', 'offload']);

    const offload = roots.find((r) => r.id === 'offload')!;
    const policy = policyFor(config);
    expect(policy.canRead(join(offload.path, 'session-1', 'spill', 'x.md'))).toBe(true);
    // The gateway writes spills; the model must not gain a write surface from it.
    expect(policy.canWrite(join(offload.path, 'x.md'))).toBe(false);
  });

  it('makes a real spill openable with file_read', async () => {
    const config = makeConfig();
    const offload = resolveArtifactRoots(config).find((r) => r.id === 'offload')!;
    const store = new OffloadStore(resolveOffloadBaseDir(undefined, config.database.path));
    const { absPath } = store.writeSpill('session-1', 'shell', 'tail of a long build\n');

    const tool = createFileReadTool({ allowedRoots: [offload.path] });
    const result = await tool.execute('call-1', { path: absPath });
    const text = (result.content as { text?: string }[]).map((b) => b.text ?? '').join('');
    expect(text).toContain('tail of a long build');
  });

  it('keeps the media cache writable (attachments land there)', async () => {
    const cacheDir = join(tmpRoot, 'media');
    const config = makeConfig({ cacheDir });
    const root = resolveArtifactRoots(config).find((r) => r.id === 'media-cache')!;
    expect(root.path).toBe(cacheDir);
    const policy = policyFor(config);
    expect(policy.canRead(join(cacheDir, 'a.jpg'))).toBe(true);
    expect(policy.canWrite(join(cacheDir, 'a.jpg'))).toBe(true);
  });

  it('registers nothing when the producer is disabled', () => {
    // An allow-list entry for a disabled feature is a wider surface than needed.
    expect(resolveArtifactRoots(makeConfig({ offloading: false })).map((r) => r.id)).toEqual([]);
  });
});
