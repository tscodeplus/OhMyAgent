/**
 * `WorkerJobRepository` ordering.
 *
 * `listByChat`/`listByBot` are reverse-chronological, ordered by `started_at`
 * alone. Two jobs admitted within the same millisecond therefore have no
 * defined order, and SQLite is free to return the older one first — which is
 * exactly what made the `/bot continue` test flake on CI (the new job was
 * reported as `job_1`). The tiebreaker is `rowid`: monotonic insertion order,
 * so "newest first" is deterministic even when timestamps collide.
 */

import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/memory/db';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';

function makeRepo(): { db: ReturnType<typeof openDatabase>; repo: WorkerJobRepository } {
  const db = openDatabase(':memory:');
  return { db, repo: new WorkerJobRepository(db) };
}

function insert(repo: WorkerJobRepository, id: string, startedAt: number): void {
  repo.insert({
    id,
    botId: 'dev',
    workerId: 'win-main',
    harness: 'codex',
    prompt: 'run the tests',
    cwd: 'E:/Code/shop',
    channel: 'feishu',
    chatId: 'oc_123',
    requestedBy: 'ou_owner',
    status: 'success',
    startedAt,
  });
}

describe('WorkerJobRepository ordering', () => {
  it('returns the later-inserted job first when started_at collides', () => {
    const { db, repo } = makeRepo();
    try {
      const at = 1_800_000_000_000;
      insert(repo, 'job_older', at);
      insert(repo, 'job_newer', at);

      expect(repo.listByChat('feishu', 'oc_123').map((row) => row.id)).toEqual([
        'job_newer',
        'job_older',
      ]);
      expect(repo.listByBot('dev').map((row) => row.id)).toEqual(['job_newer', 'job_older']);
    } finally {
      db.close();
    }
  });

  it('keeps the page cursor exclusive and the order stable across a boundary', () => {
    const { db, repo } = makeRepo();
    try {
      insert(repo, 'job_a', 1_800_000_000_000);
      insert(repo, 'job_b', 1_800_000_000_100);
      insert(repo, 'job_c', 1_800_000_000_200);

      expect(repo.listByBot('dev', 10, 1_800_000_000_200).map((row) => row.id)).toEqual([
        'job_b',
        'job_a',
      ]);
    } finally {
      db.close();
    }
  });
});
