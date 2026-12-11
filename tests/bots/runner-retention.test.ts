/**
 * State-dir retention in `scripts/oma-runner.js`.
 *
 * The worker keeps a `.json` + `.log` per job so an interrupted chat can ask "did
 * it finish" after a restart. Nothing else ever cleans that directory: an ops bot
 * runs a few jobs a day, forever, on the machine whose job is to watch disk space.
 * These tests run the real script (spawned, like sshd would) rather than a copy of
 * the logic, because the thing that must not break is the CLI the runner ships.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SOURCE = path.resolve('scripts/oma-runner.js');

let dir: string;
let runner: string;

beforeEach(() => {
  // The runner ships as CommonJS and lives outside this repo on the worker, where
  // there is no `"type": "module"` above it. Copying it to a `.cjs` keeps the test
  // on the real script instead of a re-import that would exercise different code.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oma-state-'));
  runner = path.join(dir, 'runner.cjs');
  fs.copyFileSync(SOURCE, runner);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function job(id: string, ageDays: number): void {
  const stamp = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  for (const ext of ['json', 'log']) {
    const file = path.join(dir, `${id}.${ext}`);
    fs.writeFileSync(file, ext === 'json' ? '{"exitCode":0}\n' : 'tail\n');
    fs.utimesSync(file, stamp, stamp);
  }
}

function prune(): string {
  return execFileSync(process.execPath, [runner, '--prune-state', dir], {
    encoding: 'utf8',
  });
}

function remaining(): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name !== 'runner.cjs')
    .sort();
}

describe('runner state retention', () => {
  it('deletes a job as a pair, never half of one', () => {
    // A leftover `.log` with no `.json` would make `--probe` report a job that
    // cannot be read, so the unit of retention is the job id.
    job('job_old', 30);
    job('job_new', 0);

    const output = prune();

    expect(output).toContain('pruned 2 file(s)');
    expect(remaining()).toEqual(['job_new.json', 'job_new.log']);
  });

  it('keeps the newest jobs by count', () => {
    // 205 jobs: the oldest five are beyond the 200-job window and go even though
    // they are only hours old.
    for (let i = 0; i < 205; i += 1) job(`job_${String(i).padStart(3, '0')}`, 0.01 * (205 - i));

    prune();

    const ids = new Set(remaining().map((name) => name.replace(/\.(json|log)$/, '')));
    expect(ids.size).toBe(200);
    expect(ids.has('job_000')).toBe(false);
    expect(ids.has('job_004')).toBe(false);
    expect(ids.has('job_005')).toBe(true);
    expect(ids.has('job_204')).toBe(true);
  });

  it('sweeps a stale temp file and leaves foreign files alone', () => {
    fs.writeFileSync(path.join(dir, 'job_x.json.tmp'), '{}');
    const stale = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(dir, 'job_x.json.tmp'), stale, stale);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');

    prune();

    // A crashed rename leaves the `.tmp`; it belongs to no job.
    expect(remaining()).toEqual(['notes.txt']);
  });

  it('is silent on a directory that does not exist', () => {
    // The runner prunes after every job, including the first one on a worker whose
    // state dir has not been created yet.
    const missing = path.join(dir, 'nope');
    const output = execFileSync(process.execPath, [runner, '--prune-state', missing], {
      encoding: 'utf8',
    });
    expect(output).toContain('pruned 0 file(s)');
  });
});
