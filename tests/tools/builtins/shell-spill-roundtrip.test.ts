/**
 * The round trip the whole change exists for:
 *
 *   long shell output → truncated in context, full text spilled to disk →
 *   the model is told the absolute path → that path must survive the path
 *   policy and be readable through `file_read`'s paging.
 *
 * Each piece is unit-tested next to itself; this file pins the seam between
 * them, which is where the feature silently dies (a path the policy denies turns
 * every `[Full output: …]` notice into a dead pointer).
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShellToolDefinition } from '../../../src/tools/builtins/shell/definition.js';
import { readFilePaged } from '../../../src/tools/builtins/files/paged-read.js';
import { PathAccessPolicyImpl } from '../../../src/policy/path-policy.js';
import type { AgentPolicyScope } from '../../../src/policy/types.js';

function makeCtx(overrides: Record<string, unknown> = {}) {
  return { cwd: process.cwd(), services: {}, policyScope: {} as any, ...overrides } as any;
}

function scope(): AgentPolicyScope {
  return {
    toolsProfile: 'standard',
    readRoots: [],
    writeRoots: [],
    deniedPatterns: [],
    shellExecMode: 'trusted',
    sessionApprovals: [],
    appApprovals: [],
    readOnly: false,
    computerUseEnabled: false,
    policyMode: 'balanced',
  };
}

const dirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'oma-spill-roundtrip-'));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Fails loudly, mentions a marker only present when the command actually failed. */
const FAILING_BUILD =
  "node -e \"process.stdout.write(Array.from({length:300},(_,i)=>'step '+i+' ok').join('\\n')); console.error('BUILD FAILED: TAIL-VERDICT'); process.exit(1)\"";

describe('shell spill → file_read round trip', () => {
  it('spills a failing command, then pages the spilled tail back in', async () => {
    const baseDir = await makeTempDir();
    const offload = { enabled: true, baseDir };

    const shell = createShellToolDefinition({
      maxOutputLength: 400,
      offload,
    });
    const result = await shell.execute({ command: FAILING_BUILD }, makeCtx({ sessionId: 'rt-1' }));

    // 1. The context gets head + tail only, and is an error the loop can see.
    const contextText = (result.content as any[]).map((b) => b.text ?? '').join('');
    expect(result.isError).toBe(true);
    expect(contextText.length).toBeLessThan(800);
    expect(contextText).toContain('BUILD FAILED: TAIL-VERDICT');

    // 2. It carries an absolute path under the offload root.
    const absPath = result.metadata?.fullOutputPath as string;
    expect(absPath).toBeTruthy();
    expect(absPath.startsWith(join(baseDir, 'offload'))).toBe(true);

    // 3. The path policy (as assembled by policy-services) admits that read.
    const policy = new PathAccessPolicyImpl({
      readRoots: [join(baseDir, 'workspace')],
      writeRoots: [],
      deniedPatterns: [],
      autoInjectCwd: false,
      autoInjectOffloadRoot: join(baseDir, 'offload'),
    });
    expect(policy.check({ path: absPath, operation: 'read', scope: scope() }).allowed).toBe(true);

    // 4. file_read's paging reaches the middle of the spill, not just its head.
    const page = await readFilePaged(absPath, { offset: 1, limit: 5 });
    expect(page.text.split('\n')[0]).toBe('step 0 ok');
    expect(page.truncated).toBe(true);
    expect(page.text).toContain('offset=6');

    const last = await readFilePaged(absPath, { offset: 290, limit: 20 });
    expect(last.text).toContain('BUILD FAILED: TAIL-VERDICT');
  });

  it('keeps the pre-truncation text whole in the spill', async () => {
    const baseDir = await makeTempDir();
    const shell = createShellToolDefinition({
      maxOutputLength: 100,
      offload: { enabled: true, baseDir },
    });
    const result = await shell.execute(
      { command: 'node -e "process.stdout.write(\'x\'.repeat(5000))"' },
      makeCtx({ sessionId: 'rt-2' }),
    );
    const absPath = result.metadata?.fullOutputPath as string;
    const whole = await readFilePaged(absPath, { limit: 1 });
    expect(whole.text).toHaveLength(5000);
  });
});
