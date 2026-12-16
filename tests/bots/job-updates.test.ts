/**
 * The plane's chat-update seam (MyDocs/BOT_FEATURE_PLAN.md §8, §16.4, §17.2).
 *
 * Three things are load-bearing and none of them is formatting:
 *
 *  - **one throttle, in the plane.** The sink sees at most one `running` update
 *    per job per 3 s and exactly one `finished` update, so the delivery helper
 *    never re-times an already-throttled stream.
 *  - **the completion update is the whole verdict** — status, exit code, elapsed
 *    time and the summarised tail — because the chat card cannot read the row.
 *  - **a chat push can never break a job.** A sink that throws synchronously and a
 *    sink whose promise rejects both leave the job's row exactly as it would have
 *    been: a delivery problem is not a dispatch problem (§17.2's error boundary).
 */

import { describe, expect, it, afterEach } from 'vitest';
import pino from 'pino';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppConfig, BotConfig, BotPolicyConfig, WorkerConfig } from '../../src/app/types';
import { openDatabase } from '../../src/memory/db';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';
import {
  WorkerPlane,
  type WorkerJobUpdateContext,
  type WorkerProgress,
  type WorkerRunInput,
} from '../../src/bots/worker-plane';
import { FakeTransport, type FakeScriptSource } from './fake-transport';

const silentLogger = pino({ level: 'silent' });
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const WORKER: WorkerConfig = {
  id: 'win-main',
  host: '192.168.1.203',
  port: 8022,
  user: 'ThinkPad',
  key_path: '~/.ssh/id_ed25519_worker',
  host_key_checking: 'accept-new',
  os: 'windows',
  runner: 'E:/Tools/oma-runner/runner.js',
  shell: 'node',
  exec_shell: 'powershell',
  harnesses: ['codex'],
  workspace_roots: ['E:/Code'],
};

const POLICY: BotPolicyConfig = {
  require_approval: [],
  deny_tools: [],
  undo_window_ms: 30_000,
  confirm_irreversible: [],
  max_concurrency: 2,
  max_jobs_per_hour: 10,
  max_wall_clock_ms: 1_800_000,
  first_output_timeout_ms: 120_000,
  final_grace_ms: 5_000,
  abort_on_auth_failure: true,
  wake_on_completion: true,
  allow_elevated: false,
  max_output_bytes: 8_388_608,
  allow_chat_commands: [],
};

const BOT: BotConfig = {
  id: 'dev',
  name: '小D',
  agent: 'coder',
  persona_append: '',
  channels: [{ channel: 'qq', chat: 'g:123' }],
  memory_scope: 'bot:dev',
  workers: ['win-main'],
  policy: POLICY,
};

const CONFIG = {
  database: { path: path.join(tmpdir(), 'oma-job-updates', 'app.db') },
  workers: [WORKER],
  bots: { enabled: true, items: [BOT] },
} as unknown as AppConfig;

const CODEX_LINES = [
  '{"id":"0","msg":{"type":"agent_message","message":"reading the failing test"}}',
  '{"id":"1","msg":{"type":"agent_message","message":"fixed the type error"}}',
];

/** A clock the test advances, so the plane's 3 s window is exercised without waiting. */
function clock(): { now: () => number; advance: (ms: number) => void } {
  let current = 1_700_000_000_000;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function setup(options: {
  script?: FakeScriptSource;
  sink?: (update: WorkerProgress) => void | Promise<void>;
  context?: (context: WorkerJobUpdateContext) => void;
}) {
  const db = openDatabase(':memory:');
  const repo = new WorkerJobRepository(db);
  const spillDir = mkdtempSync(path.join(tmpdir(), 'oma-job-updates-spill-'));
  const time = clock();
  const contexts: WorkerJobUpdateContext[] = [];
  const plane = new WorkerPlane({
    config: CONFIG,
    logger: silentLogger,
    workerJobRepository: repo,
    transport: new FakeTransport(options.script ?? { lines: CODEX_LINES }),
    spillDir,
    now: time.now,
    jobUpdates: (context) => {
      contexts.push(context);
      options.context?.(context);
      return options.sink;
    },
  });
  cleanups.push(async () => {
    await plane.shutdown();
    db.close();
    rmSync(spillDir, { recursive: true, force: true });
  });
  return { plane, repo, time, contexts };
}

function dispatch(overrides: Partial<WorkerRunInput> = {}): WorkerRunInput {
  return {
    botId: 'dev',
    harness: 'codex',
    prompt: 'run the tests',
    cwd: 'E:/Code/shop',
    channel: 'qq',
    chatId: 'g:123',
    requestedBy: 'ou_owner',
    ...overrides,
  };
}

describe('the plane’s chat-update sink', () => {
  it('reports the job’s own address to the sink factory', async () => {
    const { plane, contexts, repo } = setup({});
    const result = await plane.run(
      dispatch({ triggerMsg: 'om_trigger', sessionId: 'qq:g:123', wait: true }),
    );

    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      channel: 'qq',
      chatId: 'g:123',
      triggerMsg: 'om_trigger',
    });
    // The session travels with the address: the chat says where to speak, the
    // session says which conversation to resume when the job reports back (§16.3).
    expect(contexts[0].sessionId).toBe('qq:g:123');
    expect(repo.findById(result.jobId)?.session_id).toBe('qq:g:123');
  });

  it('emits throttled progress and exactly one completion, carrying the verdict', async () => {
    const updates: WorkerProgress[] = [];
    // Two lines 2 s apart: the first fires immediately, the second is inside the
    // 3 s window and must not reach the chat.
    const { plane, time } = setup({
      script: {
        lines: CODEX_LINES,
        beforeLine: () => time.advance(2_000),
      },
      sink: (update) => {
        updates.push(update);
      },
    });

    const result = await plane.run(dispatch({ wait: true }));
    expect(result.status).toBe('success');

    // Output lines only: the dispatch and started ticks are lifecycle updates
    // (kind 'state'), covered by their own test, and counting them here would
    // hide whether the 3 s throttle still holds for harness output.
    const running = updates.filter(
      (update) => update.phase === 'running' && update.kind !== 'state',
    );
    expect(running).toHaveLength(1);
    expect(running[0].line).toContain('reading the failing test');

    const finished = updates.filter((update) => update.phase === 'finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ status: 'success', exitCode: 0 });
    expect(finished[0].line).toContain('fixed the type error');
    expect(finished[0].elapsedMs).toBeGreaterThan(0);
  });

  it('keeps the job whole when the sink throws synchronously', async () => {
    const { plane, repo } = setup({
      sink: () => {
        throw new Error('chat is gone');
      },
    });

    const result = await plane.run(dispatch({ wait: true }));

    // The delivery failed; the job it reported on did not notice.
    expect(result.status).toBe('success');
    expect(repo.findById(result.jobId)?.status).toBe('success');
    expect(repo.findById(result.jobId)?.exit_code).toBe(0);
  });

  it('keeps the job whole when the sink’s promise rejects', async () => {
    const { plane, repo } = setup({
      sink: async () => {
        throw new Error('QQ 40054 quota exceeded');
      },
    });

    const result = await plane.run(dispatch({ wait: true }));

    expect(result.status).toBe('success');
    expect(repo.findById(result.jobId)?.status).toBe('success');
  });

  it('reports a job cancelled while queued, which never reached the transport', async () => {
    const updates: WorkerProgress[] = [];
    const { plane, repo, time } = setup({
      script: { hang: true },
      sink: (update) => {
        updates.push(update);
      },
    });

    // First job holds the (worker, cwd) lock; the second queues behind it.
    const holder = await plane.run(dispatch({ cwd: 'E:/Code/shop' }));
    const queued = await plane.run(dispatch({ cwd: 'E:/Code/shop' }));
    expect(queued.status).toBe('queued');

    time.advance(5_000);
    const cancelled = await plane.cancel('dev', queued.jobId);
    expect(cancelled.cancelled).toBe(true);

    // Wait for the queued job's row to settle before reading the updates.
    const started = Date.now();
    while (repo.findById(queued.jobId)?.ended_at == null) {
      if (Date.now() - started > 3_000) throw new Error('queued job did not settle');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const finished = updates.filter(
      (update) => update.jobId === queued.jobId && update.phase === 'finished',
    );
    expect(finished).toHaveLength(1);
    expect(finished[0].status).toBe('cancelled');

    await plane.cancel('dev', holder.jobId);
  });
});
