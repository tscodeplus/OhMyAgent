/**
 * `--exec-shell` and `--check` in `scripts/oma-runner.js`.
 *
 * The `exec` harness used to be PowerShell on every platform, which made a
 * Linux worker need `pwsh`. The interpreter is now the worker's choice, and the
 * probe asks the runner itself (`--check`) instead of running `exec --version`.
 * Both are CLI behaviour of a script that ships to the worker, so they are
 * tested by spawning the real script rather than by re-importing its logic.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SOURCE = path.resolve('scripts/oma-runner.js');

let dir: string;
let runner: string;

beforeEach(() => {
  // Same reasoning as runner-retention.test.ts: the worker has no package.json
  // above the runner, so it runs as CommonJS. A `.cjs` copy keeps the test on the
  // real script instead of a differently-loaded import.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oma-exec-'));
  runner = path.join(dir, 'runner.cjs');
  fs.copyFileSync(SOURCE, runner);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(
  args: string[],
  input = '',
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [runner, ...args], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function canRun(bin: string, args: string[]): boolean {
  const result = spawnSync(bin, args, { stdio: 'ignore', timeout: 20_000 });
  return !result.error && result.status === 0;
}

const POWERSHELL = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const HAS_BASH = canRun('bash', ['--noprofile', '--norc', '-c', 'exit 0']);
const HAS_POWERSHELL = canRun(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']);

describe('runner exec interpreter', () => {
  it.skipIf(!HAS_BASH)('runs a bash script from stdin and passes its output through', () => {
    const result = run(
      ['--exec-file', '-', '--exec-shell', 'bash'],
      "printf 'hello from bash\\n'\n",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('hello from bash');
    // The audit line says which interpreter ran, so a log reader can tell.
    expect(result.stderr).toContain('"execShell":"bash"');
  });

  it.skipIf(!HAS_BASH)('keeps the script off the command line and returns its exit code', () => {
    // A `$` and a quote would be re-parsed if the script were an argument; via
    // stdin they are just bytes. The non-zero code must survive untouched.
    const result = run(['--exec-file', '-', '--exec-shell', 'bash'], "x='a b'; exit 7\n");

    expect(result.status).toBe(7);
    expect(result.stderr).toContain('OMA-PID');
  });

  it('rejects an interpreter it does not implement', () => {
    const result = run(['--exec-file', '-', '--exec-shell', 'zsh'], 'exit 0\n');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--exec-shell must be powershell or bash');
  });

  it.skipIf(!HAS_BASH)('--check exits 0 when the configured interpreter is runnable', () => {
    const result = run(['--check', '--exec-shell', 'bash']);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('check ok (bash via bash)');
  });

  it.skipIf(!HAS_POWERSHELL)(
    'passes non-ASCII PowerShell output through as UTF-8',
    () => {
      // A redirected stdout defaults to the console's ANSI code page (936 on a
      // Chinese system), which turned `Get-ChildItem` dates into `����` in the job
      // tail. The preamble pins the output encoding, so the bytes the gateway
      // reads are the UTF-8 it decodes.
      const result = run(['--exec-file', '-', '--exec-shell', 'powershell'], "'上午 10:46:28'\n");

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('上午 10:46:28');
      expect(result.stdout).not.toContain('\uFFFD');
      // PowerShell startup can exceed the 10s default under full-suite load.
    },
    30_000,
  );

  it.skipIf(!HAS_POWERSHELL)(
    '--check exits 0 for PowerShell too',
    () => {
      const result = run(['--check', '--exec-shell', 'powershell']);

      expect(result.status).toBe(0);
    },
    // PowerShell startup can exceed the 10s default under full-suite load.
    30_000,
  );

  it.skipIf(!HAS_BASH)('--check fails when the elevation bridge is not installed', () => {
    const result = run([
      '--check',
      '--exec-shell',
      'bash',
      '--elevated',
      path.join(dir, 'missing'),
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('elevation bridge not installed');
  });

  it.skipIf(!HAS_BASH)('--check passes once the bridge inbox exists', () => {
    fs.mkdirSync(path.join(dir, 'bridge', 'inbox'), { recursive: true });
    const result = run(['--check', '--exec-shell', 'bash', '--elevated', path.join(dir, 'bridge')]);

    expect(result.status).toBe(0);
  });
});
