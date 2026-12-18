/**
 * The runner's half of the cwd allowlist (`--workspace-root`).
 *
 * The gateway's check is textual because the remote path does not exist on the
 * phone; a junction under a workspace root can still point anywhere. The runner
 * resolves the real path, so this is the only side that can catch it. The test
 * runs the real script (spawned, like sshd would) rather than a copy of the
 * logic, because the CLI is what ships to the worker.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SOURCE = path.resolve('scripts/oma-runner.js');
/** `EXIT_BAD_CWD` in the script. */
const EXIT_BAD_CWD = 91;

let dir: string;
let runner: string;
let root: string;
let outside: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oma-wsroot-'));
  runner = path.join(dir, 'runner.cjs');
  fs.copyFileSync(SOURCE, runner);
  root = path.join(dir, 'workspace');
  outside = path.join(dir, 'elsewhere');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Run the self-test argv path in `cwd`; returns the exit code. */
function run(cwd: string, roots: string[]): number {
  const argv = JSON.stringify([process.execPath, '-e', 'process.exit(0)']);
  const args = [runner, '--exec', argv, '--cwd', cwd];
  for (const entry of roots) args.push('--workspace-root', entry);
  try {
    execFileSync(process.execPath, args, { input: '', stdio: ['pipe', 'pipe', 'pipe'] });
    return 0;
  } catch (err) {
    return (err as { status?: number }).status ?? -1;
  }
}

describe('runner workspace roots', () => {
  it('refuses a cwd outside every root', () => {
    expect(run(outside, [root])).toBe(EXIT_BAD_CWD);
  });

  it('is boundary-aware: a sibling with the root as a prefix is outside', () => {
    const sibling = `${root}-old`;
    fs.mkdirSync(sibling);
    expect(run(sibling, [root])).toBe(EXIT_BAD_CWD);
  });

  it('accepts a cwd inside a root', () => {
    expect(run(root, [root])).toBe(0);
  });

  it('keeps the historical behaviour with no roots (older gateway)', () => {
    expect(run(outside, [])).toBe(0);
  });
});
