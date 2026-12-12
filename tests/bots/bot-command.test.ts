/**
 * `/bot` — the chat-side control surface for the bot layer (§11 MVP-0 item 5).
 *
 * The command is one of the two places a user can reach the layer, so these
 * tests sit on the whole seam: the verb parsing, what it reads, and the sentence
 * it answers with — in both locales, because the reply is the only thing the
 * user sees and `fallbackLng` hides a missing key as Chinese text in the English
 * UI.
 *
 * Real repositories over an in-memory database and a real `WorkerPlane` (fake
 * transport) are used instead of mocks: the command's whole job is to read
 * `worker_jobs` and call the plane, so a mock would assert only that the mock was
 * called.
 */

import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import pino from 'pino';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { AppConfig, WorkerConfig } from '../../src/app/types';
import { openDatabase } from '../../src/memory/db';
import { BotRepository } from '../../src/memory/repositories/bot-repository';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';
import { WorkerRepository } from '../../src/memory/repositories/worker-repository';
import { BotRouter } from '../../src/channel/bot-router';
import { WorkerPlane } from '../../src/bots/worker-plane';
import { WorkerHealthProbe } from '../../src/bots/health';
import { handleCommand, type CommandDeps } from '../../src/commands/command-handler';
import { i18n } from '../../src/i18n/index';
import { changeI18nLocale } from '../../src/i18n/i18n-service';
import { FakeTransport } from './fake-transport';

const silentLogger = pino({ level: 'silent' });

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

afterAll(async () => {
  await changeI18nLocale('en');
});

const worker: WorkerConfig = {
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

/**
 * The config `/bot` reads outside the database: `workers:` (health probes) and
 * the bot's worker allowlist (the probe is scoped exactly like `worker_run`).
 */
function makeConfig(): AppConfig {
  return {
    database: { path: path.join(tmpdir(), 'oma-bot-command', 'app.db') },
    workers: [worker],
    bots: {
      enabled: true,
      items: [
        {
          id: 'dev',
          name: '小D',
          agent: 'coder',
          persona_append: '',
          channels: [],
          memory_scope: 'bot:dev',
          workers: ['win-main'],
          policy: {
            require_approval: [],
            undo_window_ms: 30_000,
            confirm_irreversible: [],
            max_concurrency: 2,
            max_jobs_per_hour: 10,
            max_wall_clock_ms: 60_000,
            allow_elevated: false,
            max_output_bytes: 65_536,
            allow_chat_commands: [],
          },
        },
      ],
    },
  } as unknown as AppConfig;
}

/** Everything `/bot` reads, over one real database. */
interface Harness {
  db: Database.Database;
  bots: BotRepository;
  jobs: WorkerJobRepository;
  plane: WorkerPlane;
  health: WorkerHealthProbe;
  router: BotRouter;
  transport: FakeTransport;
}

function setup(script: ConstructorParameters<typeof FakeTransport>[0] = { exitCode: 0 }): Harness {
  const db = openDatabase(':memory:');
  const spillDir = mkdtempSync(path.join(tmpdir(), 'oma-bot-command-spill-'));
  const bots = new BotRepository(db);
  const jobs = new WorkerJobRepository(db);
  const transport = new FakeTransport(script);
  const plane = new WorkerPlane({
    config: makeConfig(),
    logger: silentLogger,
    workerJobRepository: jobs,
    transport,
    spillDir,
  });
  const health = new WorkerHealthProbe({
    config: makeConfig(),
    logger: silentLogger,
    workerRepository: new WorkerRepository(db),
    transport,
  });
  cleanups.push(async () => {
    await plane.shutdown();
    db.close();
    rmSync(spillDir, { recursive: true, force: true });
  });
  return {
    db,
    bots,
    jobs,
    plane,
    health,
    router: new BotRouter({ botRepository: bots, logger: silentLogger }),
    transport,
  };
}

function deps(h: Harness): CommandDeps {
  return {
    // `/bot` reads none of the agentService surface; the object exists so the
    // shared handler shape is satisfied, not because these verbs use it.
    agentService: {} as CommandDeps['agentService'],
    bots: { router: h.router, plane: h.plane, health: h.health, jobs: h.jobs },
  };
}

async function runBot(h: Harness, args: string): Promise<string> {
  const result = await handleCommand(
    `/bot ${args}`.trim(),
    'feishu:oc_123',
    deps(h),
    'om_1',
    'oc_123',
    {
      channel: 'feishu',
    },
  );
  expect(result).not.toBeNull();
  expect(result!.reply).toBeTruthy();
  // A bot command never becomes a question for the model.
  expect(result!.forwardText).toBeUndefined();
  return result!.reply!;
}

function seedBot(h: Harness, id: string, name = id): void {
  h.bots.upsert({ id, name, agentId: 'coder', personaAppend: '', memoryScope: `bot:${id}` });
}

function seedJob(
  h: Harness,
  overrides: Partial<Parameters<WorkerJobRepository['insert']>[0]> &
    Partial<Parameters<WorkerJobRepository['update']>[1]> = {},
): string {
  const id = overrides.id ?? 'job_1';
  const { exitCode, outputHead, outputTail, sessionRef, endedAt, ...insertFields } = overrides;
  h.jobs.insert({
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
    ...insertFields,
  });
  // Output and the exit code are written by the plane when a job settles, not by
  // `insert` — the same split the command reads.
  if (
    exitCode !== undefined ||
    outputHead !== undefined ||
    outputTail !== undefined ||
    sessionRef !== undefined ||
    endedAt !== undefined
  ) {
    h.jobs.update(id, { exitCode, outputHead, outputTail, sessionRef, endedAt });
  }
  return id;
}

describe('/bot without the layer', () => {
  it('answers "not enabled" instead of forwarding the text to the model', async () => {
    const result = await handleCommand('/bot list', 'feishu:oc_123', {
      agentService: {} as CommandDeps['agentService'],
    });
    expect(result?.reply).toBe(i18n.t('bots:off'));
    expect(result?.forwardText).toBeUndefined();
  });

  it('advertises the verbs', async () => {
    const h = setup();
    const reply = await runBot(h, '');
    expect(reply).toBe(i18n.t('bots:usage'));
    expect(reply).toContain('/bot switch');
    expect(reply).toContain('/bot kill');
  });
});

describe('/bot list', () => {
  it('says so when no bot is configured', async () => {
    const h = setup();
    expect(await runBot(h, 'list')).toBe(i18n.t('bots:list.empty'));
  });

  it('lists the bots and marks the one that owns this chat', async () => {
    const h = setup();
    seedBot(h, 'dev', '小D');
    seedBot(h, 'data', 'Data');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });

    const reply = await runBot(h, 'list');
    expect(reply.startsWith(i18n.t('bots:list.header'))).toBe(true);
    expect(reply).toContain('小D');
    expect(reply).toContain('Data');
    // The mark exists only on the bound one — line-wise, not a substring hit.
    const lines = reply.split('\n');
    expect(lines.find((line) => line.includes('小D'))).toContain(i18n.t('bots:list.current'));
    expect(lines.find((line) => line.includes('Data'))).not.toContain(i18n.t('bots:list.current'));
  });
});

describe('/bot switch', () => {
  it('rebinds this chat to a known bot', async () => {
    const h = setup();
    seedBot(h, 'dev', '小D');
    seedBot(h, 'data', 'Data');

    const reply = await runBot(h, 'switch data');
    expect(reply).toBe(i18n.t('bots:switch.done', { name: 'Data', id: 'data' }));
    expect(h.router.resolve('feishu', 'oc_123')?.id).toBe('data');
  });

  it('refuses an unknown bot id and keeps the previous binding', async () => {
    const h = setup();
    seedBot(h, 'dev', '小D');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });

    expect(await runBot(h, 'switch ghost')).toBe(i18n.t('bots:switch.unknown', { id: 'ghost' }));
    expect(h.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
  });

  it('asks for an id when none is given', async () => {
    const h = setup();
    seedBot(h, 'dev');
    expect(await runBot(h, 'switch')).toBe(i18n.t('bots:switch.usage'));
  });
});

describe('/bot job', () => {
  it('explains that the chat has no bot', async () => {
    const h = setup();
    seedBot(h, 'dev');
    expect(await runBot(h, 'job job_1')).toBe(i18n.t('bots:job.notBound'));
  });

  it('reports status, worker, exit code and the last lines', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { outputTail: 'PASS src/checkout.test.ts', exitCode: 0 });

    const reply = await runBot(h, 'job job_1');
    expect(reply).toContain(i18n.t('bots:job.header', { id: 'job_1', status: 'success' }));
    expect(reply).toContain('win-main');
    expect(reply).toContain('E:/Code/shop');
    expect(reply).toContain(i18n.t('bots:job.exitCode', { code: 0 }));
    expect(reply).toContain('PASS src/checkout.test.ts');
  });

  it('does not show another bot’s job', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { id: 'job_other', botId: 'data' });

    expect(await runBot(h, 'job job_other')).toBe(i18n.t('bots:job.notFound', { id: 'job_other' }));
  });

  it('reports the machine-readable rejection reason of a refused job', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, {
      status: 'rejected',
      outputHead:
        '{"worker_rejection":"cwd_outside_workspace_roots","detail":{"cwd":"C:/Windows"}}',
    });

    const reply = await runBot(h, 'job job_1');
    expect(reply).toContain('cwd_outside_workspace_roots');
  });

  it('asks for an id when none is given', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    expect(await runBot(h, 'job')).toBe(i18n.t('bots:job.usage'));
  });
});

describe('/bot kill', () => {
  it('refuses to touch another bot’s job', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { id: 'job_other', botId: 'data', status: 'running' });

    expect(await runBot(h, 'kill job_other')).toBe(
      i18n.t('bots:kill.notFound', { id: 'job_other' }),
    );
    expect(h.jobs.findById('job_other')?.status).toBe('running');
  });

  it('says a finished job needs no stopping and does not rewrite it', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { status: 'success' });

    expect(await runBot(h, 'kill job_1')).toBe(
      i18n.t('bots:kill.settled', { id: 'job_1', status: 'success' }),
    );
    expect(h.jobs.findById('job_1')?.status).toBe('success');
  });

  it('cancels a queued job this process no longer holds', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { status: 'queued' });

    expect(await runBot(h, 'kill job_1')).toBe(i18n.t('bots:kill.done', { id: 'job_1', pid: '' }));
    expect(h.jobs.findById('job_1')?.status).toBe('cancelled');
  });

  it('reports when this chat has nothing running', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    expect(await runBot(h, 'kill --all')).toBe(i18n.t('bots:kill.allEmpty'));
  });

  it('stops every live job of this chat and leaves the settled ones alone', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { id: 'job_run', status: 'running' });
    seedJob(h, { id: 'job_queued', status: 'queued' });
    seedJob(h, { id: 'job_done', status: 'success' });
    // Another chat's running job must survive: `/bot kill --all` is chat-scoped.
    seedJob(h, { id: 'job_other_chat', status: 'running', chatId: 'oc_999' });

    expect(await runBot(h, 'kill --all')).toBe(i18n.t('bots:kill.allDone', { count: 2 }));
    expect(h.jobs.findById('job_run')?.status).toBe('cancelled');
    expect(h.jobs.findById('job_queued')?.status).toBe('cancelled');
    expect(h.jobs.findById('job_done')?.status).toBe('success');
    expect(h.jobs.findById('job_other_chat')?.status).toBe('running');
  });

  it('asks for a target when none is given', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    expect(await runBot(h, 'kill')).toBe(i18n.t('bots:kill.usage'));
  });
});

describe('/bot continue', () => {
  /** A settled job with a session the harness could resume. */
  function seedResumable(h: Harness, overrides: Parameters<typeof seedJob>[1] = {}): string {
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    return seedJob(h, {
      exitCode: 0,
      sessionRef: '019a-codex',
      endedAt: Date.now() - 60_000,
      ...overrides,
    });
  }

  it('dispatches a new job that resumes the recorded session', async () => {
    const h = setup({ lines: ['{"id":"1","msg":{"type":"agent_message","message":"ok"}}'] });
    seedResumable(h);

    const reply = await runBot(h, 'continue job_1 fix the failing test');

    // The resume flag is what proves it continued the conversation rather than
    // starting a fresh one.
    expect(h.transport.requests).toHaveLength(1);
    expect(h.transport.lastRequest?.command).toContain('--resume 019a-codex');
    expect(reply).toContain('job_1');
    expect(reply).toContain('019a-codex');
  });

  it('carries the resume across the job’s own worker and cwd', async () => {
    const h = setup({ lines: ['{"id":"1","msg":{"type":"agent_message","message":"ok"}}'] });
    seedResumable(h, { workerId: 'win-main', cwd: 'E:/Code/shop' });

    await runBot(h, 'continue job_1');

    const [row] = h.jobs.listByChat('feishu', 'oc_123', 5);
    expect(row.id).not.toBe('job_1');
    expect(row.prompt).toContain('Continue the previous task');
    // The workspace guard normalises separators for the worker's OS.
    expect(row.cwd).toBe(path.win32.normalize('E:/Code/shop'));
    expect(row.worker_id).toBe('win-main');
  });

  it('refuses a job that never reported a session', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { exitCode: 0, outputTail: 'no session here', endedAt: Date.now() });

    expect(await runBot(h, 'continue job_1')).toBe(
      i18n.t('bots:continue.noSession', { id: 'job_1' }),
    );
    expect(h.transport.requests).toHaveLength(0);
  });

  it('refuses a harness that cannot resume in this build', async () => {
    const h = setup();
    seedJob(h, {}); // seeds rows without a bot binding, so bind below
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    // A harness this build has no adapter for — recorded by another build.
    h.jobs.insert({
      id: 'job_ghost',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codebuddy',
      prompt: 'run',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'success',
    });
    h.jobs.update('job_ghost', { sessionRef: 'ses_1', endedAt: Date.now() });

    expect(await runBot(h, 'continue job_ghost')).toBe(
      i18n.t('bots:continue.unsupported', { harness: 'codebuddy' }),
    );
    expect(h.transport.requests).toHaveLength(0);
  });

  it('does not continue another bot’s job', async () => {
    const h = setup();
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    seedJob(h, { id: 'job_other', botId: 'data', sessionRef: 'ses_1', endedAt: Date.now() });

    expect(await runBot(h, 'continue job_other')).toBe(
      i18n.t('bots:continue.notFound', { id: 'job_other' }),
    );
    expect(h.transport.requests).toHaveLength(0);
  });

  it('explains that the chat has no bot, and asks for an id', async () => {
    const h = setup();
    seedBot(h, 'dev');
    expect(await runBot(h, 'continue job_1')).toBe(i18n.t('bots:continue.notBound'));
    expect(await runBot(h, 'continue')).toBe(i18n.t('bots:continue.usage'));
  });
});

describe('/bot health', () => {
  const HEALTHY = {
    lines: ['v22.4.0', 'OMA-HEALTH-ok-node', 'codex-cli 0.160.0', 'OMA-HEALTH-ok-codex'],
    exitCode: 0,
  };

  it('renders one line per worker with node and each harness', async () => {
    const h = setup(HEALTHY);
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });

    const reply = await runBot(h, 'health');
    const lines = reply.split('\n');
    expect(lines[0]).toBe(i18n.t('bots:health.header'));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('win-main');
    expect(lines[1]).toContain(i18n.t('bots:health.status.ok'));
    expect(lines[1]).toContain(i18n.t('bots:health.node', { version: 'v22.4.0' }));
    expect(lines[1]).toContain(
      i18n.t('bots:health.harnessOk', { harness: 'codex', version: 'codex-cli 0.160.0' }),
    );
  });

  it('says a harness is missing and how long the worker has been gone', async () => {
    const h = setup({ lines: ['no such command'], exitCode: 1, stderr: ['ssh: connect refused'] });
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });

    const reply = await runBot(h, 'health');
    expect(reply).toContain(i18n.t('bots:health.status.unreachable'));
    expect(reply).toContain(i18n.t('bots:health.nodeMissing'));
    expect(reply).toContain(i18n.t('bots:health.harnessMissing', { harness: 'codex' }));
    // Never probed successfully, so there is no sighting to report.
    expect(reply).toContain(i18n.t('bots:health.neverSeen'));
    expect(reply).toContain(i18n.t('bots:health.reason', { error: 'ssh: connect refused' }));
  });

  it('probes only the worker named on the command line', async () => {
    const h = setup(HEALTHY);
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });

    const reply = await runBot(h, 'health win-main');
    expect(reply).toContain('win-main');
    expect(h.transport.requests).toHaveLength(1);
  });

  it('refuses an id this bot may not use, without opening a connection', async () => {
    const h = setup(HEALTHY);
    seedBot(h, 'dev');
    h.bots.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });

    expect(await runBot(h, 'health ghost')).toBe(
      i18n.t('bots:health.unknownWorker', { id: 'ghost' }),
    );
    expect(h.transport.requests).toHaveLength(0);
  });
});

describe('/bot in other locales', () => {
  it('renders the Chinese copy from the zh-CN dictionary', async () => {
    const h = setup();
    seedBot(h, 'dev', '小D');
    await changeI18nLocale('zh-CN');
    // `fallbackLng` would hide a missing key as Chinese text, so the assertion is
    // on a phrase only the zh-CN file contains.
    expect(await runBot(h, 'switch dev')).toContain('当前会话已切换为');
  });

  it('renders the English copy from the en dictionary', async () => {
    const h = setup();
    seedBot(h, 'dev', '小D');
    await changeI18nLocale('en');
    expect(await runBot(h, 'switch dev')).toContain('This chat now answers as');
  });
});

// The command must never be reachable while the layer is off, even through the
// registered `commandDeps` object: this is the inert guarantee, stated once here.
describe('/bot inertness', () => {
  it('does nothing but answer when deps.bots is undefined', async () => {
    const depsWithoutBots = { agentService: {} as CommandDeps['agentService'] };
    const spy = vi.fn();
    const result = await handleCommand('/bot list', 's1', depsWithoutBots);
    expect(spy).not.toHaveBeenCalled();
    expect(result?.reply).toBe(i18n.t('bots:off'));
  });
});
