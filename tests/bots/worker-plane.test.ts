/**
 * The worker plane: admission, lifecycle, retention (MyDocs/BOT_FEATURE_PLAN.md §7, §15.4).
 *
 * No SSH host is involved — the transport is a scripted fake, which is what makes
 * the interesting cases testable at all: a `cwd` outside the allowlist, a bot
 * over its hourly budget, a job queued behind another one on the same directory,
 * and a run that has to be killed.
 */

import { describe, expect, it, afterEach } from 'vitest';
import pino from 'pino';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type {
  AppConfig,
  BotConfig,
  BotPolicyConfig,
  BotsSectionConfig,
  WorkerConfig,
} from '../../src/app/types';
import { openDatabase } from '../../src/memory/db';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';
import {
  WorkerPlane,
  deriveJobTitle,
  type WorkerJobUpdateSinkFactory,
  type WorkerProgress,
  type WorkerRunInput,
} from '../../src/bots/worker-plane';
import { parseRejectionHead, type StageSegment } from '../../src/bots/types';
import { OUTPUT_HEAD_CHARS } from '../../src/bots/output-spill';
import type { WorkerTransport } from '../../src/bots/ssh-transport';
import { FakeTransport, type FakeScriptSource } from './fake-transport';

const silentLogger = pino({ level: 'silent' });

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

// ── Fixtures ──

function policy(overrides: Partial<BotPolicyConfig> = {}): BotPolicyConfig {
  return {
    deny_tools: [],
    max_concurrency: 2,
    max_jobs_per_hour: 10,
    max_wall_clock_ms: 1_800_000,
    first_output_timeout_ms: 120_000,
    final_grace_ms: 5_000,
    abort_on_auth_failure: true,
    wake_on_completion: true,
    allow_elevated: false,
    max_output_bytes: 8_388_608,
    ...overrides,
  };
}

function worker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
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
    harnesses: ['codex', 'claude', 'pi', 'dsh'],
    workspace_roots: ['E:/Code', 'D:/data'],
    ...overrides,
  };
}

function bot(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'dev',
    name: '小D',
    agent: 'coder',
    persona_append: '',
    channels: [{ channel: 'feishu', chat: 'oc_test' }],
    memory_scope: 'bot:dev',
    workers: ['win-main'],
    policy: policy(),
    ...overrides,
  };
}

function config(options: { workers?: WorkerConfig[]; bots?: BotsSectionConfig } = {}): AppConfig {
  return {
    database: { path: path.join(tmpdir(), 'oma-plane-test', 'app.db') },
    workers: options.workers ?? [worker()],
    bots: options.bots ?? { enabled: true, items: [bot()] },
  } as unknown as AppConfig;
}

interface Harness {
  plane: WorkerPlane;
  repo: WorkerJobRepository;
  db: Database.Database;
  spillDir: string;
  transport: FakeTransport;
}

function setup(
  options: {
    config?: AppConfig;
    script?: FakeScriptSource;
    transport?: WorkerTransport;
    progressIntervalMs?: number;
    killGraceMs?: number;
    now?: () => number;
    logger?: pino.Logger;
    jobUpdates?: WorkerJobUpdateSinkFactory;
  } = {},
): Harness {
  const db = openDatabase(':memory:');
  const repo = new WorkerJobRepository(db);
  const spillDir = mkdtempSync(path.join(tmpdir(), 'oma-plane-spill-'));
  const transport = new FakeTransport(options.script ?? { exitCode: 0 });
  const plane = new WorkerPlane({
    config: options.config ?? config(),
    logger: options.logger ?? silentLogger,
    workerJobRepository: repo,
    transport: options.transport ?? transport,
    spillDir,
    ...(options.progressIntervalMs !== undefined
      ? { progressIntervalMs: options.progressIntervalMs }
      : {}),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.jobUpdates ? { jobUpdates: options.jobUpdates } : {}),
  });
  cleanups.push(async () => {
    await plane.shutdown();
    db.close();
    rmSync(spillDir, { recursive: true, force: true });
  });
  return { plane, repo, db, spillDir, transport };
}

function dispatch(overrides: Partial<WorkerRunInput> = {}): WorkerRunInput {
  return {
    botId: 'dev',
    harness: 'codex',
    prompt: 'run the tests',
    cwd: 'E:/Code/shop',
    channel: 'feishu',
    chatId: 'oc_test',
    requestedBy: 'ou_owner',
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// A codex stream with one session event, so `session_ref` has something to find.
const CODEX_LINES = [
  '{"id":"0","msg":{"type":"session_configured","session_id":"019a-codex"}}',
  '{"id":"1","msg":{"type":"agent_message","message":"fixed the type error"}}',
  '{"id":"2","msg":{"type":"task_complete"}}',
];

// ── Admission ──

describe('worker plane admission', () => {
  it('refuses a bot id that is not in bots.items', async () => {
    const { plane, repo } = setup();
    const result = await plane.run(dispatch({ botId: 'nope' }));

    expect(result.status).toBe('rejected');
    expect(result.rejection?.reason).toBe('unknown_bot');
    const row = repo.findById(result.jobId);
    expect(row?.status).toBe('rejected');
    expect(parseRejectionHead(row?.output_head ?? null)?.reason).toBe('unknown_bot');
  });

  it('refuses a bot that lists no workers', async () => {
    const { plane } = setup({
      config: config({ bots: { enabled: true, items: [bot({ workers: [] })] } }),
    });
    const result = await plane.run(dispatch());
    expect(result.rejection?.reason).toBe('worker_not_configured');
  });

  it('refuses a worker id that is not configured', async () => {
    const { plane } = setup({
      config: config({ bots: { enabled: true, items: [bot({ workers: ['ghost'] })] } }),
    });
    const result = await plane.run(dispatch());
    expect(result.rejection?.reason).toBe('unknown_worker');
    expect(result.rejection?.detail?.worker).toBe('ghost');
  });

  it('refuses a worker the bot may not use, naming the allowed list', async () => {
    const { plane } = setup({ config: config({ workers: [worker(), worker({ id: 'win-2' })] }) });
    const result = await plane.run(dispatch({ workerId: 'win-2' }));
    expect(result.rejection?.reason).toBe('worker_not_allowed');
    expect(result.rejection?.detail?.allowed).toBe('win-main');
  });

  it('refuses a harness id this build does not implement', async () => {
    const { plane } = setup();
    const result = await plane.run(dispatch({ harness: 'workbuddy' }));
    expect(result.rejection?.reason).toBe('harness_not_supported');
    expect(result.rejection?.detail?.harness).toBe('workbuddy');
  });

  it('refuses a harness the worker does not declare', async () => {
    const { plane } = setup({
      config: config({ workers: [worker({ harnesses: ['codex'] })] }),
    });
    const result = await plane.run(dispatch({ harness: 'claude' }));
    expect(result.rejection?.reason).toBe('harness_not_supported');
    expect(result.rejection?.detail?.supported).toBe('codex');
  });

  it('refuses a cwd outside workspace_roots and never opens the transport', async () => {
    const { plane, transport, repo } = setup();
    const result = await plane.run(dispatch({ cwd: 'C:/Windows/System32' }));

    expect(result.status).toBe('rejected');
    expect(result.rejection?.reason).toBe('cwd_outside_workspace_roots');
    expect(result.rejection?.detail?.cwd).toBe('C:\\Windows\\System32');
    expect(transport.requests).toHaveLength(0);
    expect(repo.findById(result.jobId)?.output_head?.split('\n')[1]).toContain(
      'outside workspace_roots',
    );
  });

  it('refuses a ../.. escape from an allowed root', async () => {
    const { plane, transport } = setup();
    const result = await plane.run(dispatch({ cwd: 'E:/Code/../../../Windows' }));
    expect(result.rejection?.reason).toBe('cwd_outside_workspace_roots');
    expect(transport.requests).toHaveLength(0);
  });

  it('checks the static guards before the budget guards', async () => {
    // Both would refuse; the cwd reason must win, because a refusal must not be
    // reported as a quota problem.
    const { plane } = setup({
      config: config({
        bots: { enabled: true, items: [bot({ policy: policy({ max_concurrency: 1 }) })] },
      }),
      transport: new FakeTransport({ hang: true }),
    });
    await plane.run(dispatch({ cwd: 'E:/Code/first' }));
    const second = await plane.run(dispatch({ cwd: 'C:/Windows' }));
    expect(second.rejection?.reason).toBe('cwd_outside_workspace_roots');
  });

  it('queues a second job on the same directory and names the holder in the log', async () => {
    const lines: Array<Record<string, any>> = [];
    const logger = pino({ level: 'info' }, {
      write: (line: string) => lines.push(JSON.parse(line) as Record<string, any>),
    } as any);
    const { plane } = setup({ logger, script: { hang: true } });
    const first = await plane.run(dispatch({ cwd: 'E:/Code/a' }));
    expect(first.status).toBe('running');

    const second = await plane.run(dispatch({ cwd: 'E:/Code/a' }));
    expect(second.status).toBe('queued');
    // The wait is on an in-process lock: the log is the only way to tell a
    // slow job from a stuck one.
    const queued = lines.find(
      (l) => l.msg === '[bots] worker job queued behind another job on the same directory',
    );
    expect(queued?.holder?.jobId).toBe(first.jobId);
  });

  it('treats Windows paths that differ only in case as one directory', async () => {
    const { plane } = setup({ script: { hang: true } });
    const first = await plane.run(dispatch({ cwd: 'E:/Code/a' }));
    expect(first.status).toBe('running');

    // Same directory on Windows: it must queue, not run beside the first job.
    const second = await plane.run(dispatch({ cwd: 'e:/code/a' }));
    expect(second.status).toBe('queued');

    await plane.cancel('dev', second.jobId);
    await plane.cancel('dev', first.jobId);
  });

  it('queues behind a job another process is running on the same directory', async () => {
    // Two gateways can share one database (Termux + the desktop sidecar). Each
    // has its own in-memory lock, so only the ledger's unique running slot can
    // stop two agents from editing the same worktree.
    const db = openDatabase(':memory:');
    const repo = new WorkerJobRepository(db);
    const spillDir = mkdtempSync(path.join(tmpdir(), 'oma-plane-spill-'));
    const makePlane = (): WorkerPlane =>
      new WorkerPlane({
        config: config(),
        logger: silentLogger,
        workerJobRepository: repo,
        transport: new FakeTransport({ hang: true }),
        spillDir,
      });
    const first = makePlane();
    const second = makePlane();
    cleanups.push(async () => {
      await first.shutdown();
      await second.shutdown();
      db.close();
      rmSync(spillDir, { recursive: true, force: true });
    });

    const a = await first.run(dispatch({ cwd: 'E:/Code/shared' }));
    expect(a.status).toBe('running');
    const b = await second.run(dispatch({ cwd: 'E:/Code/shared' }));
    expect(b.status).toBe('queued');
    expect(repo.findById(b.jobId)?.status).toBe('queued');

    // Settle both before the shared cleanup: the queued one is waiting on the
    // other plane's running slot, not on a process this plane can terminate.
    await second.cancel('dev', b.jobId);
    await first.cancel('dev', a.jobId);
  });

  it('reclaims a leaked directory lock instead of queuing behind a dead holder', async () => {
    const { plane, repo, transport } = setup({ script: { lines: CODEX_LINES } });
    // A dispatch that threw between taking the slot and registering its job:
    // the key is held, no live job owns it, and nothing can ever release it.
    const key = 'win-main\u0000e:\\code\\leak';
    (plane as any).locks.tryAcquire(key);
    (plane as any).lockHolders.set(key, { jobId: 'job_phantom', at: Date.now() });

    const result = await plane.run(dispatch({ cwd: 'E:/Code/leak' }));
    expect(result.status).toBe('queued');

    // The waiter reclaims the key and runs instead of waiting out its wall clock.
    await waitFor(() => transport.requests.length === 1);
    await waitFor(() => repo.findById(result.jobId)?.status === 'success');
  });

  it('enforces max_concurrency on live jobs', async () => {
    const { plane } = setup({
      config: config({
        bots: { enabled: true, items: [bot({ policy: policy({ max_concurrency: 1 }) })] },
      }),
      script: { hang: true },
    });
    const first = await plane.run(dispatch({ cwd: 'E:/Code/a' }));
    expect(first.status).toBe('running');

    const second = await plane.run(dispatch({ cwd: 'E:/Code/b' }));
    expect(second.status).toBe('rejected');
    expect(second.rejection?.reason).toBe('concurrency_limit');
    expect(second.rejection?.detail?.limit).toBe(1);
  });

  it('enforces max_jobs_per_hour on jobs that actually ran', async () => {
    const { plane } = setup({
      config: config({
        bots: {
          enabled: true,
          items: [bot({ policy: policy({ max_jobs_per_hour: 1, max_concurrency: 2 }) })],
        },
      }),
    });
    const first = await plane.run(dispatch({ cwd: 'E:/Code/a', wait: true }));
    expect(first.status).toBe('success');

    const second = await plane.run(dispatch({ cwd: 'E:/Code/b' }));
    expect(second.rejection?.reason).toBe('hourly_limit');
  });

  it('does not let refused dispatches spend the hourly budget', async () => {
    // A `cwd` typo must not rate-limit the bot out of existence (§15.4).
    const { plane } = setup({
      config: config({
        bots: { enabled: true, items: [bot({ policy: policy({ max_jobs_per_hour: 1 }) })] },
      }),
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      const refused = await plane.run(dispatch({ cwd: 'C:/Windows' }));
      expect(refused.rejection?.reason).toBe('cwd_outside_workspace_roots');
    }
    const accepted = await plane.run(dispatch({ cwd: 'E:/Code/shop', wait: true }));
    expect(accepted.status).toBe('success');
  });
});

// ── Execution ──

describe('worker plane settle → completion notice (v44)', () => {
  it('stamps a settled job `pending` so a wake lost to a crash is recoverable', async () => {
    const { plane, repo } = setup({ script: { lines: CODEX_LINES, exitCode: 0 } });
    const result = await plane.run(dispatch({ wait: true, sessionId: 'webui:p1' }));

    // Written before the sink fires: the moment a row says "settled", the
    // conversation is owed a notice, and only the boot recovery can still send it
    // if this process does not survive to the wake.
    expect(repo.findById(result.jobId)!.wake_state).toBe('pending');
  });

  it('leaves the state empty for a job with no session to report to', async () => {
    const { plane, repo } = setup({ script: { lines: CODEX_LINES, exitCode: 0 } });
    const result = await plane.run(dispatch({ wait: true }));

    // Nothing to wake: the chat still got the result card.
    expect(repo.findById(result.jobId)!.wake_state).toBeNull();
  });
});

describe('worker plane execution', () => {
  it('runs a job to success and records exit code, session and output', async () => {
    const { plane, repo, transport } = setup({ script: { lines: CODEX_LINES, exitCode: 0 } });
    const result = await plane.run(dispatch({ wait: true }));

    expect(result.status).toBe('success');
    expect(result.exitCode).toBe(0);
    expect(result.sessionRef).toBe('019a-codex');
    expect(result.summary).toContain('fixed the type error');

    const row = repo.findById(result.jobId)!;
    expect(row.status).toBe('success');
    expect(row.exit_code).toBe(0);
    expect(row.output_head).toContain('fixed the type error');
    expect(row.session_ref).toBe('019a-codex');
    expect(row.ended_at).not.toBeNull();
    expect(row.output_full).toBeNull();

    // The remote command carries the runner contract and no prompt (§7.1).
    const request = transport.requests[0];
    // The cwd is the normalised remote path (Windows separators) — the same
    // string the lock key and the row use.
    // The command carries the runner contract, the job id (so the worker can keep
    // a state file for a restart to read) and no prompt (§7.1).
    expect(request.command).toContain('node E:/Tools/oma-runner/runner.js --harness codex');
    expect(request.command).toContain('--prompt-file -');
    expect(request.command).toContain(`--job-id ${row.id}`);
    expect(request.command).toContain('--cwd E:\\Code\\shop');
    expect(request.prompt).toBe('run the tests');
    expect(request.command).not.toContain('run the tests');
  });

  it('returns immediately for an asynchronous dispatch, then finishes in the background', async () => {
    const { plane, repo, transport } = setup({ script: { lines: CODEX_LINES } });
    const result = await plane.run(dispatch());

    expect(result.status).toBe('running');
    expect(result.pid).toBe(4_000);
    await waitFor(() => repo.findById(result.jobId)?.status === 'success');
    expect(transport.requests).toHaveLength(1);
  });

  it('marks a non-zero exit as error and keeps the stderr text when stdout is empty', async () => {
    const { plane, repo } = setup({
      script: { lines: [], stderr: ['runner: cwd does not exist'], exitCode: 91 },
    });
    const result = await plane.run(dispatch({ wait: true }));

    expect(result.status).toBe('error');
    const row = repo.findById(result.jobId)!;
    expect(row.exit_code).toBe(91);
    expect(row.output_tail).toContain('cwd does not exist');
  });

  it('throttles progress to one update per interval', async () => {
    let clock = 1_000_000;
    const { plane } = setup({
      script: {
        lines: CODEX_LINES,
        beforeLine: () => {
          // 2 s between lines: the first tick fires immediately, the third one
          // lands 4 s after it and crosses the 3 s throttle.
          clock += 2_000;
        },
      },
      now: () => clock,
    });
    const updates: Array<{ phase: string; line: string }> = [];
    await plane.run(
      dispatch({
        wait: true,
        onProgress: (update) => updates.push({ phase: update.phase, line: update.line }),
      }),
    );

    // Lines arrive at t+2s, t+4s, t+6s → the first and the third cross a 3 s
    // window (the first tick fires immediately), plus the final marker.
    expect(updates.filter((update) => update.phase === 'running')).toHaveLength(2);
    expect(updates[updates.length - 1].phase).toBe('finished');
  });

  it('spills output past the head window and pages it back', async () => {
    const body = 'x'.repeat(OUTPUT_HEAD_CHARS) + 'TAIL-MARKER\n';
    const { plane, repo } = setup({ script: { lines: [body] } });
    const result = await plane.run(dispatch({ wait: true }));

    const row = repo.findById(result.jobId)!;
    expect(row.output_full).toBeDefined();
    const onDisk = readFileSync(row.output_full!, 'utf8');
    expect(onDisk).toContain('TAIL-MARKER');

    const page = await plane.readOutput('dev', result.jobId, { offset: 0, limit: 16 });
    expect(page?.text).toBe('x'.repeat(16));
    expect(page?.totalBytes).toBeGreaterThan(OUTPUT_HEAD_CHARS);

    const lastPage = await plane.readOutput('dev', result.jobId, {
      offset: page!.totalBytes - 16,
      limit: 16,
    });
    expect(lastPage?.eof).toBe(true);
    expect(lastPage?.text).toContain('TAIL-MARKER');
  });

  it('serves a short job from the row when there is no spill file', async () => {
    const { plane } = setup({ script: { lines: ['{"type":"message","text":"short"}'] } });
    const result = await plane.run(dispatch({ harness: 'pi', wait: true }));

    const page = await plane.readOutput('dev', result.jobId);
    expect(page?.text).toContain('short');
    expect(page?.eof).toBe(true);
  });

  it('serves a running job from its spill file instead of an empty page', async () => {
    // The row only learns head/tail when the job settles; before that the spill
    // file is the whole log, and answering from the row made a busy job look mute.
    const { plane } = setup({
      script: { lines: ['WORKING-LINE'], hangAfterLines: true },
    });
    const result = await plane.run(dispatch());

    let page = await plane.readOutput('dev', result.jobId);
    for (let attempt = 0; attempt < 100 && !page?.text.includes('WORKING-LINE'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      page = await plane.readOutput('dev', result.jobId);
    }
    expect(page?.live).toBe(true);
    expect(page?.text).toContain('WORKING-LINE');
  });

  it('ends a job whose harness reported completion but kept the channel open', async () => {
    // job_113ea4d096a5: codex printed its whole answer, then a grandchild holding
    // the inherited stdout pipe kept `close` from firing — 305 s of "running,
    // silent" over a finished job, ended by cancelling it by hand.
    const { plane, repo, transport } = setup({
      config: config({
        bots: {
          enabled: true,
          items: [bot({ policy: policy({ final_grace_ms: 40 }) })],
        },
      }),
      script: { lines: CODEX_LINES, hangAfterLines: true },
    });

    const result = await plane.run(dispatch({ wait: true, timeoutMs: 5_000 }));

    expect(result.status).toBe('success');
    // Our kill, not the harness's verdict: no exit code to report.
    expect(result.exitCode).toBeNull();
    expect(transport.terminated[0]).toBe(true);
    const row = repo.findById(result.jobId)!;
    expect(row.status).toBe('success');
    expect(row.exit_code).toBeNull();
    expect(row.output_head).toContain('fixed the type error');
  });

  it('does not cut a harness that keeps working after saying it is done', async () => {
    const { plane, transport } = setup({
      config: config({
        bots: { enabled: true, items: [bot({ policy: policy({ final_grace_ms: 10_000 }) })] },
      }),
      script: {
        lines: [...CODEX_LINES, ...CODEX_LINES],
        resolveAfterMs: 30,
        exitCode: 0,
      },
    });

    const result = await plane.run(dispatch({ wait: true, timeoutMs: 5_000 }));
    expect(result.status).toBe('success');
    expect(transport.terminated[0]).toBe(false);
  });

  it('stops a waiting dispatch at its own ceiling, not the lock’s 30-minute one', async () => {
    // The sync ceiling is the caller's whole promise: a job queued behind
    // another on the same directory must not hold a tool call for the wall
    // clock the queued job itself is allowed.
    const { plane } = setup({ script: { hang: true }, killGraceMs: 10 });
    const holder = await plane.run(dispatch());
    const started = Date.now();
    const waiting = await plane.run(dispatch({ wait: true, timeoutMs: 50 }));

    expect(Date.now() - started).toBeLessThan(2_000);
    // It did not run: the lock is still held, so the row is queued and the call
    // says so instead of pretending success or killing the queued job.
    expect(waiting.status).toBe('queued');
    expect(waiting.summary).toContain('still running');
    expect(holder.status).toBe('running');
  });

  it('answers cancel even when the transport never confirms the kill', async () => {
    // A dead SSH link can keep `close` from ever firing. The stop button (and
    // shutdown) must still answer; the row says cancelled with the uncertainty
    // recorded, rather than hanging until the process is restarted.
    let finish!: (result: { exitCode: null; stderr: string; cancelled: boolean }) => void;
    const stuck: WorkerTransport = {
      run: () => ({
        pid: 11,
        done: new Promise((resolve) => {
          finish = resolve;
        }),
        terminate: () => {
          /* the link is gone: nothing ever confirms */
        },
      }),
    };
    const { plane, repo } = setup({ transport: stuck, killGraceMs: 10 });
    const result = await plane.run(dispatch());

    const started = Date.now();
    const cancelled = await plane.cancel('dev', result.jobId);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(cancelled).toMatchObject({ cancelled: true, killUnconfirmed: true });
    // The row stays `running`: the process may still be alive, and releasing the
    // cross-process directory slot would let a second agent into the worktree.
    expect(repo.findById(result.jobId)?.status).toBe('running');

    // Let the background execution finish so the harness cleanup is not a hang.
    finish({ exitCode: null, stderr: '', cancelled: true });
  });

  it('times a job out at the request ceiling', async () => {
    const { plane, repo, transport } = setup({ script: { hang: true } });
    const updates: WorkerProgress[] = [];
    const result = await plane.run(
      dispatch({ wait: true, timeoutMs: 30, onProgress: (update) => updates.push(update) }),
    );

    expect(result.status).toBe('timeout');
    expect(transport.terminated[0]).toBe(true);
    const row = repo.findById(result.jobId)!;
    expect(row.status).toBe('timeout');
    expect(row.output_tail).toContain('wall clock limit');
    // The resolved budget is stored once and is the same number the kill used
    // and the card was shown: no second computation that could drift.
    expect(row.timeout_ms).toBe(30);
    expect(updates[0]?.budgetMs).toBe(30);
  });

  /**
   * A harness that writes nothing at all is stuck, and waiting for the wall clock
   * to say so costs the whole budget: a codex run with an expired OAuth token sat
   * silent for seven minutes and the chat only learned "no output" afterwards.
   */
  it('kills a job that never writes anything, well before the wall clock', async () => {
    const { plane, repo, transport } = setup({
      config: config({
        bots: {
          enabled: true,
          items: [
            bot({ policy: policy({ first_output_timeout_ms: 40, max_wall_clock_ms: 60_000 }) }),
          ],
        },
      }),
      script: { hang: true },
    });
    const result = await plane.run(dispatch({ wait: true }));

    expect(result.status).toBe('timeout');
    expect(transport.terminated[0]).toBe(true);
    const row = repo.findById(result.jobId)!;
    expect(row.output_tail).toContain('no output in 40ms');
  });

  it('leaves a job that is merely slow alone once it has written something', async () => {
    const { plane, repo } = setup({
      config: config({
        bots: { enabled: true, items: [bot({ policy: policy({ first_output_timeout_ms: 30 }) })] },
      }),
      script: {
        lines: ['{"type":"message","text":"thinking"}'],
        exitCode: 0,
        resolveAfterMs: 120,
      },
    });
    const result = await plane.run(dispatch({ harness: 'pi', wait: true }));

    expect(result.status).toBe('success');
    expect(repo.findById(result.jobId)?.output_tail).not.toContain('no output in');
  });

  /**
   * A 401 is retried by the harness with backoff, so the job is already lost when
   * it appears: claude spent 153 s in `api_retry` loops on a dead key, and waiting
   * out the wall clock is what turned one bad key into a 7-minute task.
   */
  it('aborts on an authentication failure instead of waiting for the retries', async () => {
    const { plane, repo, transport } = setup({
      script: {
        stderr: ['ERROR codex_login::auth::manager: Failed to refresh token status=403 Forbidden'],
        resolveAfterMs: 5_000,
      },
    });
    const result = await plane.run(dispatch({ wait: true }));

    expect(result.status).toBe('error');
    expect(transport.terminated[0]).toBe(true);
    const row = repo.findById(result.jobId)!;
    expect(row.status).toBe('error');
    expect(row.output_tail).toContain('cannot authenticate');
  });

  it('keeps the retries when abort_on_auth_failure is off', async () => {
    const { plane, repo } = setup({
      config: config({
        bots: {
          enabled: true,
          items: [
            bot({
              policy: policy({ abort_on_auth_failure: false, max_wall_clock_ms: 60_000 }),
            }),
          ],
        },
      }),
      script: { lines: ['{"error_status":401,"error":"authentication_failed"}'], exitCode: 0 },
    });
    const result = await plane.run(dispatch({ wait: true }));

    expect(result.status).toBe('success');
    expect(repo.findById(result.jobId)?.output_tail).not.toContain('cannot authenticate');
  });

  it('does not mistake a job that prints a 401 for a broken harness', async () => {
    const { plane } = setup({
      script: { lines: ['GET /admin 401 Unauthorized', 'log line: unauthorized'], exitCode: 0 },
    });
    const result = await plane.run(dispatch({ harness: 'pi', wait: true }));

    // Reading a server log is a normal task; only harness/provider self-diagnosis
    // counts as an authentication failure.
    expect(result.status).toBe('success');
  });

  /**
   * The row only learns its head/tail when the job settles, so a status poll
   * during the run used to answer `status: running` and an empty "last lines"
   * block. One bot polled a healthy five-minute codex scan, saw nothing, called
   * it hung and cancelled it — the output was in the spill file the whole time.
   */
  it('reports what a running job is doing, not just that it is running', async () => {
    let clock = 1_700_000_000_000;
    const { plane } = setup({
      script: {
        lines: [
          '{"type":"item.started","item":{"type":"command_execution","command":"Get-ChildItem C:\\ -Recurse"}}',
        ],
        resolveAfterMs: 3_000,
      },
      now: () => clock,
    });
    const result = await plane.run(dispatch());
    await waitFor(() => (plane.getStatus('dev', result.jobId)?.outputChars ?? 0) > 0);

    clock += 5_000;
    const view = plane.getStatus('dev', result.jobId)!;
    expect(view.live).toBe(true);
    expect(view.outputChars).toBeGreaterThan(0);
    expect(view.silenceMs).toBe(5_000);
    // The running command, not an empty tail: the model can tell working from hung.
    expect(view.lastLines).toContain('Get-ChildItem');

    await plane.cancel('dev', result.jobId);
  });

  it('cancels a running job, reporting the pid it signalled', async () => {
    const { plane, repo } = setup({ script: { hang: true } });
    const result = await plane.run(dispatch());
    await waitFor(() => repo.findById(result.jobId)?.status === 'running');
    await waitFor(() => plane.getStatus('dev', result.jobId)?.live === true);

    const cancelled = await plane.cancel('dev', result.jobId);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.killedPid).toBe(4_000);
    expect(cancelled.status).toBe('cancelled');
    expect(repo.findById(result.jobId)?.status).toBe('cancelled');
  });

  it('cancels a job that is still queued, without ever starting it', async () => {
    const { plane, repo, transport } = setup({ script: { hang: true } });
    const first = await plane.run(dispatch({ cwd: 'E:/Code/shop' }));
    const second = await plane.run(dispatch({ cwd: 'E:/Code/shop' }));
    expect(second.status).toBe('queued');

    const cancelled = await plane.cancel('dev', second.jobId);
    expect(cancelled.cancelled).toBe(true);
    expect(repo.findById(second.jobId)?.status).toBe('cancelled');
    // Only the first job ever reached the transport.
    expect(transport.requests).toHaveLength(1);

    await plane.cancel('dev', first.jobId);
  });

  it('serialises two jobs on the same (worker, cwd) and lets them run in parallel elsewhere', async () => {
    const { plane, repo, transport } = setup({
      config: config({
        // Three live rows at the peak: running + queued + a second cwd.
        bots: { enabled: true, items: [bot({ policy: policy({ max_concurrency: 3 }) })] },
      }),
      script: { hang: true },
    });
    const first = await plane.run(dispatch({ cwd: 'E:/Code/shop' }));
    const sameCwd = await plane.run(dispatch({ cwd: 'E:/Code/shop/./' }));
    expect(sameCwd.status).toBe('queued');

    const otherCwd = await plane.run(dispatch({ cwd: 'D:/data/etl' }));
    expect(otherCwd.status).toBe('running');
    expect(transport.requests).toHaveLength(2);

    // Releasing the first job hands the key to the queued one.
    await plane.cancel('dev', first.jobId);
    await waitFor(() => repo.findById(sameCwd.jobId)?.status === 'running');
    expect(transport.requests).toHaveLength(3);

    await plane.cancel('dev', sameCwd.jobId);
    await plane.cancel('dev', otherCwd.jobId);
  });

  it('scopes job lookups to the dispatching bot', async () => {
    const { plane } = setup({ script: { lines: CODEX_LINES } });
    const result = await plane.run(dispatch({ wait: true }));

    expect(plane.getStatus('other-bot', result.jobId)).toBeUndefined();
    expect(await plane.readOutput('other-bot', result.jobId)).toBeUndefined();
    expect((await plane.cancel('other-bot', result.jobId)).cancelled).toBe(false);
  });

  it('refuses wait: true end to end only through the tool ceiling, not the plane', async () => {
    // The plane honours `wait` regardless of duration; the 60 s ceiling is the
    // tool's (worker_run), so a direct caller may still wait on a long job.
    const { plane } = setup({ script: { lines: CODEX_LINES } });
    const result = await plane.run(dispatch({ wait: true, timeoutMs: 1_800_000 }));
    expect(result.status).toBe('success');
  });
});

describe('worker plane task identity (v45)', () => {
  it('derives a card title from the prompt when the caller gave none', async () => {
    const { plane, repo } = setup({ script: { lines: CODEX_LINES, exitCode: 0 } });
    const result = await plane.run(
      dispatch({ wait: true, prompt: '\n# Fix the **checkout** flow\nsecond line' }),
    );

    expect(repo.findById(result.jobId)?.title).toBe('Fix the checkout flow');
  });

  it('strips list/markdown markers, collapses whitespace and caps at 60 chars', () => {
    expect(deriveJobTitle('-   **run**   the tests')).toBe('run the tests');
    expect(deriveJobTitle('1. do it')).toBe('do it');
    expect(deriveJobTitle('  \n  ')).toBe('');

    const long = deriveJobTitle('x'.repeat(80));
    expect(long).toHaveLength(60);
    expect(long.endsWith('…')).toBe(true);
  });

  it('keeps the caller title, trimmed, over the prompt', async () => {
    const { plane, repo } = setup({ script: { lines: CODEX_LINES, exitCode: 0 } });
    const result = await plane.run(
      dispatch({ wait: true, title: '  Deploy staging  ', prompt: 'irrelevant' }),
    );

    expect(repo.findById(result.jobId)?.title).toBe('Deploy staging');
  });

  it('gives a refused dispatch the same task identity', async () => {
    const { plane, repo } = setup();
    const result = await plane.run(dispatch({ cwd: 'C:/Windows', title: 'Install the service' }));

    expect(result.status).toBe('rejected');
    expect(repo.findById(result.jobId)).toMatchObject({
      title: 'Install the service',
      root_job_id: result.jobId,
      round_no: 1,
    });
  });

  it('inherits the root and increments the round from the parent job', async () => {
    const { plane, repo } = setup({ script: { lines: CODEX_LINES, exitCode: 0 } });
    const first = await plane.run(dispatch({ wait: true }));
    const second = await plane.run(dispatch({ wait: true, parentJobId: first.jobId }));
    const third = await plane.run(dispatch({ wait: true, parentJobId: second.jobId }));

    expect(repo.findById(first.jobId)).toMatchObject({ root_job_id: first.jobId, round_no: 1 });
    expect(repo.findById(second.jobId)).toMatchObject({ root_job_id: first.jobId, round_no: 2 });
    expect(repo.findById(third.jobId)).toMatchObject({ root_job_id: first.jobId, round_no: 3 });
    expect(repo.listByRoot(first.jobId).map((row) => row.id)).toEqual([
      third.jobId,
      second.jobId,
      first.jobId,
    ]);

    // Two reruns of round 1 are two rounds, not two rows both called round 2.
    const sibling = await plane.run(dispatch({ wait: true, parentJobId: first.jobId }));
    expect(repo.findById(sibling.jobId)?.round_no).toBe(4);
    expect(new Set(repo.listByRoot(first.jobId).map((row) => row.round_no)).size).toBe(
      repo.listByRoot(first.jobId).length,
    );
  });
});

describe('worker plane lifecycle ticks (v45)', () => {
  it('announces the dispatch before any harness line, with the task identity', async () => {
    const ticks: WorkerProgress[] = [];
    const { plane } = setup({
      progressIntervalMs: 0,
      script: { lines: CODEX_LINES, exitCode: 0 },
      jobUpdates: () => (update) => {
        ticks.push(update as WorkerProgress);
      },
    });
    await plane.run(dispatch({ wait: true }));

    // The first thing the chat hears is not an output line: it is the task
    // itself, which is what makes a queued or silent job visible at all.
    const first = ticks[0]!;
    expect(first.kind).toBe('state');
    expect(first.status).toBe('running');
    // The derived title travels with it, so the row is named without a fetch.
    expect(first.line).toBe('run the tests');
    expect(first.stageHistory).toEqual([]);
  });
});

describe('worker plane stage ring (v45)', () => {
  /** One codex `agent_message` line, which the adapter turns into a stage. */
  const message = (id: number, text: string): string =>
    `{"id":"${id}","msg":{"type":"agent_message","message":"${text}"}}`;

  it('records one segment per changed stage, and closes the last one at finish', async () => {
    const { plane, repo } = setup({
      progressIntervalMs: 0,
      script: {
        lines: [
          message(1, 'reading files'),
          message(2, 'running tests'),
          // The same stage again: a tick, not a change, so no new segment.
          message(3, 'running tests'),
          '{"id":"4","msg":{"type":"task_complete"}}',
        ],
        exitCode: 0,
      },
    });
    const updates: WorkerProgress[] = [];
    const result = await plane.run(
      dispatch({ wait: true, onProgress: (update) => updates.push(update) }),
    );

    const stages = JSON.parse(repo.findById(result.jobId)!.stage_log!) as StageSegment[];
    expect(stages.map((segment) => segment.stage)).toEqual(['reading files', 'running tests']);
    // A settled job has no open segment: the timeline is a history, not a cursor.
    expect(stages.every((segment) => segment.endedAt !== undefined)).toBe(true);

    const running = updates.filter((update) => update.phase === 'running');
    expect(running[running.length - 1]?.stage).toBe('running tests');
    expect(running[running.length - 1]?.stageHistory).toHaveLength(2);
  });

  it('releases the directory lock when the row cannot be written', async () => {
    // A dispatch takes the (worker, cwd) lock before it writes the row. If the
    // write fails, the lock used to stay taken with no job behind it - every
    // later dispatch on that directory queued forever behind a ghost.
    const { plane, repo } = setup({ script: { lines: CODEX_LINES, exitCode: 0 } });
    const original = repo.insert.bind(repo);
    let failed = false;
    repo.insert = ((...args: Parameters<typeof original>) => {
      if (!failed) {
        failed = true;
        throw new Error('database is locked');
      }
      return original(...args);
    }) as typeof repo.insert;

    await expect(plane.run(dispatch())).rejects.toThrow('database is locked');

    // The next job on the same directory runs instead of queueing.
    const next = await plane.run(dispatch({ wait: true }));
    expect(repo.findById(next.jobId)?.status).toBe('success');
  });

  it('ends the stage timeline on the last line, even when the throttle dropped it', async () => {
    // The ring keeps one line per ≥3 s; a harness that ends within that window
    // would leave the timeline a sample short of the job's actual end.
    const { plane, repo } = setup({
      progressIntervalMs: 60_000,
      script: {
        lines: [message(1, 'reading files'), message(2, 'running tests'), message(3, 'done')],
        exitCode: 0,
      },
    });
    const result = await plane.run(dispatch({ wait: true }));

    const stages = JSON.parse(repo.findById(result.jobId)!.stage_log!) as StageSegment[];
    expect(stages.map((segment) => segment.stage)).toEqual(['reading files', 'done']);
    // Closed history: the last segment is the job's end, not an open cursor.
    expect(stages.every((segment) => segment.endedAt !== undefined)).toBe(true);
  });

  it('keeps the newest 20 segments so a chatty harness cannot grow the column', async () => {
    const { plane, repo } = setup({
      progressIntervalMs: 0,
      script: {
        lines: Array.from({ length: 25 }, (_, i) => message(i, `stage ${i}`)),
        exitCode: 0,
      },
    });
    const result = await plane.run(dispatch({ wait: true }));

    const stages = JSON.parse(repo.findById(result.jobId)!.stage_log!) as StageSegment[];
    expect(stages).toHaveLength(20);
    expect(stages[stages.length - 1]?.stage).toBe('stage 24');
    expect(stages[0]?.stage).toBe('stage 5');
  });
});

describe('worker plane — exec and elevation (§7.4, §7.6)', () => {
  it('dispatches an exec job as a script on stdin, with the job id for state', async () => {
    const { plane, transport, repo } = setup({
      config: config({
        workers: [worker({ harnesses: ['codex', 'exec'], state_dir: 'E:/Tools/oma-runner/state' })],
      }),
      script: { lines: ['Installed: 7-Zip 24.09'], exitCode: 0 },
    });

    const result = await plane.run(
      dispatch({ harness: 'exec', prompt: 'winget install --id 7zip.7zip --silent' }),
    );

    expect(result.status).toBe('running');
    const request = transport.requests[0];
    expect(request.command).toContain('--exec-file -');
    // Not a harness: no --harness/--prompt-file in the command line at all.
    expect(request.command).not.toContain('--harness');
    expect(request.command).toContain('--job-id');
    expect(request.command).toContain('--state-dir E:/Tools/oma-runner/state');
    expect(request.command).not.toContain('winget install');
    expect(request.prompt).toBe('winget install --id 7zip.7zip --silent');

    await waitFor(() => repo.findById(result.jobId)?.status === 'success');
    expect(repo.findById(result.jobId)?.harness).toBe('exec');
  });

  it('routes an elevated exec through the bridge, and only an exec may ask', async () => {
    const { plane, transport } = setup({
      config: config({
        workers: [
          worker({
            harnesses: ['codex', 'exec'],
            elevated_root: 'E:/Tools/oma-runner/elevated',
          }),
        ],
        bots: { enabled: true, items: [bot({ policy: policy({ allow_elevated: true }) })] },
      }),
      script: { lines: ['ok'], exitCode: 0 },
    });

    await plane.run(dispatch({ harness: 'exec', prompt: 'msiexec /i x.msi /qn', elevated: true }));
    expect(transport.requests[0].command).toContain('--elevated E:/Tools/oma-runner/elevated');

    // An agent CLI cannot be elevated: there is no token to hand it.
    const refused = await plane.run(dispatch({ harness: 'codex', elevated: true }));
    expect(refused.rejection?.reason).toBe('elevation_not_allowed');
    expect(transport.requests).toHaveLength(1);
  });

  it('sends the worker exec_shell and refuses elevation when it is not PowerShell', async () => {
    const { plane, transport } = setup({
      config: config({
        workers: [
          worker({
            os: 'linux',
            harnesses: ['exec'],
            exec_shell: 'bash',
            elevated_root: '/opt/oma/elevated',
            workspace_roots: ['/srv/app'],
          }),
        ],
        bots: { enabled: true, items: [bot({ policy: policy({ allow_elevated: true }) })] },
      }),
      script: { lines: ['ok'], exitCode: 0 },
    });

    await plane.run(dispatch({ harness: 'exec', prompt: 'echo hi', cwd: '/srv/app' }));
    expect(transport.requests[0].command).toContain('--exec-shell bash');

    // The bridge runs `-EncodedCommand`: a bash script would be handed to
    // PowerShell, so the dispatch is refused before it starts.
    const refused = await plane.run(
      dispatch({ harness: 'exec', prompt: 'systemctl restart x', cwd: '/srv/app', elevated: true }),
    );
    expect(refused.rejection?.reason).toBe('elevation_not_allowed');
    expect(transport.requests).toHaveLength(1);
  });

  it('refuses elevation when the bot is not allowed to elevate', async () => {
    const { plane, transport, repo } = setup({
      config: config({
        workers: [worker({ harnesses: ['exec'], elevated_root: 'E:/Tools/oma-runner/elevated' })],
      }),
    });

    const result = await plane.run(
      dispatch({ harness: 'exec', prompt: 'schtasks /create ...', elevated: true }),
    );

    expect(result.status).toBe('rejected');
    expect(result.rejection?.reason).toBe('elevation_not_allowed');
    expect(parseRejectionHead(repo.findById(result.jobId)?.output_head ?? '')?.reason).toBe(
      'elevation_not_allowed',
    );
    expect(transport.requests).toHaveLength(0);
  });

  it('refuses elevation when the worker has no bridge configured', async () => {
    const { plane, transport } = setup({
      config: config({
        workers: [worker({ harnesses: ['exec'] })],
        bots: { enabled: true, items: [bot({ policy: policy({ allow_elevated: true }) })] },
      }),
    });

    const result = await plane.run(
      dispatch({ harness: 'exec', prompt: 'Get-Service spooler', elevated: true }),
    );

    expect(result.rejection?.reason).toBe('elevation_not_configured');
    expect(transport.requests).toHaveLength(0);
  });

  it('probes through the runner with the state dir and the bridge root', async () => {
    // Restart recovery reads a job back from the worker; both paths have to be on
    // one command line, because the phone does not record which one owns the job.
    const probeScript = { lines: ['{"found":false}'] };
    const { plane, transport } = setup({
      config: config({
        workers: [
          worker({
            state_dir: 'E:/Tools/oma-runner/state',
            elevated_root: 'E:/Tools/oma-runner/elevated',
          }),
        ],
      }),
      script: probeScript,
    });
    const row = (await plane.run(dispatch({ wait: true }))).jobId;
    transport.requests.length = 0;

    await plane.probeJob(row);

    const command = transport.requests[0].command;
    expect(command).toContain('--probe');
    expect(command).toContain('--state-dir E:/Tools/oma-runner/state');
    expect(command).toContain('--elevated E:/Tools/oma-runner/elevated');
  });

  it('answers defaultCwd from the bot’s first allowed worker, and refuses a foreign one', () => {
    const { plane } = setup();
    expect(plane.defaultCwd('dev')).toBe('E:/Code');
    expect(plane.defaultCwd('dev', 'win-main')).toBe('E:/Code');
    expect(plane.defaultCwd('dev', 'other-worker')).toBeUndefined();
    expect(plane.defaultCwd('nope')).toBeUndefined();
  });
});
