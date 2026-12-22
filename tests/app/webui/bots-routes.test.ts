/**
 * Bot layer WebUI API (`bots-routes.ts`, MyDocs/BOT_FEATURE_PLAN.md §16).
 *
 * Two things this file exists to prove:
 *
 *  - **§17.1's inert path.** With no runtime mounted, every endpoint answers
 *    `{ enabled: false, … }` and nothing throws — the WebUI's "how to enable" empty
 *    state is a payload, not a 404 or a 500.
 *  - **The board's contract.** Counts, the running/recent split, one progress line
 *    instead of the output, paged output, and the three actions (stop / rerun /
 *    continue) going through the plane so the policy gates still apply.
 */

import { describe, it, expect, afterEach } from 'vitest';
import Fastify from 'fastify';
import pino from 'pino';
import type Database from 'better-sqlite3';
import type { AppConfig, BotConfig, WorkerConfig } from '../../../src/app/types';
import { openDatabase } from '../../../src/memory/db';
import { createBotRuntime, type BotRuntime } from '../../../src/app/composers/bot-runtime';
import { registerBotsRoutes } from '../../../src/app/webui/bots-routes';
import { WorkerJobRepository } from '../../../src/memory/repositories/worker-job-repository';
import { FakeTransport } from '../../bots/fake-transport';

const silentLogger = pino({ level: 'silent' });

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
  harnesses: ['codex', 'claude'],
  workspace_roots: ['E:/Code'],
};

function botConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'dev',
    name: '小D',
    agent: 'coder',
    persona_append: 'dispatch work with worker_run',
    channels: [{ channel: 'feishu', chat: 'oc_123' }],
    memory_scope: 'bot:dev',
    workers: ['win-main'],
    policy: {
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
    },
    ...overrides,
  };
}

function appConfig(items: BotConfig[] = [botConfig()]): AppConfig {
  return {
    database: { path: './data/test.db' },
    workers: [worker],
    bots: { enabled: true, items },
  } as unknown as AppConfig;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

interface Harness {
  db: Database.Database;
  app: ReturnType<typeof Fastify>;
  runtime?: BotRuntime;
  transport: FakeTransport;
  jobs: WorkerJobRepository;
}

async function setup(
  options: {
    enabled?: boolean;
    transport?: FakeTransport;
    items?: BotConfig[];
    /** Override the whole config — how the "no `bots:` section" case is built. */
    config?: AppConfig;
  } = {},
): Promise<Harness> {
  const db = openDatabase(':memory:');
  cleanups.push(() => {
    db.close();
  });

  const config = options.config ?? appConfig(options.items);
  let runtime: BotRuntime | undefined;
  const transport = options.transport ?? new FakeTransport({ lines: ['ok'], exitCode: 0 });
  if (options.enabled !== false) {
    runtime = createBotRuntime({
      config,
      db,
      logger: silentLogger,
      resolveAgent: (agentId) => (agentId === 'coder' ? { id: 'coder' } : undefined),
      policyCenter: undefined,
      getServices: () => undefined,
      transport,
    });
    if (runtime) {
      const started: BotRuntime = runtime;
      cleanups.push(async () => started.shutdown());
    }
  }

  const app = Fastify({ logger: false });
  registerBotsRoutes(app, {
    db,
    getConfig: () => config,
    getRuntime: () => runtime,
  });
  await app.ready();
  cleanups.push(async () => app.close());

  return { db, app, runtime, transport, jobs: new WorkerJobRepository(db) };
}

/**
 * Every route this module registers, as the pair the inert tests drive.
 *
 * Completeness is the point: the §17.1 promise is per route, and a new endpoint
 * added without the `live()` guard must fail here rather than in a browser as a
 * 500. `expected` is the disabled shape that endpoint promises its caller.
 */
const BOT_ROUTES: Array<{ method: 'GET' | 'POST' | 'DELETE'; url: string; expected: object }> = [
  { method: 'GET', url: '/api/bots', expected: { enabled: false, bots: [] } },
  { method: 'GET', url: '/api/bots/workers', expected: { enabled: false, workers: [] } },
  { method: 'GET', url: '/api/bots/bindings', expected: { enabled: false, bindings: [] } },
  {
    method: 'POST',
    url: '/api/bots/workers/win-main/health',
    expected: { enabled: false, ok: false },
  },
  { method: 'POST', url: '/api/bots/dev/bindings', expected: { enabled: false, ok: false } },
  {
    method: 'DELETE',
    url: '/api/bots/dev/bindings/feishu/oc_123',
    expected: { enabled: false, ok: false },
  },
  { method: 'GET', url: '/api/bots/dev', expected: { enabled: false, bot: null } },
  { method: 'GET', url: '/api/bots/dev/jobs', expected: { enabled: false, jobs: [] } },
  { method: 'GET', url: '/api/bots/jobs/job_1', expected: { enabled: false, job: null } },
  {
    method: 'GET',
    url: '/api/bots/jobs/job_1/output',
    expected: { enabled: false, eof: true },
  },
  { method: 'POST', url: '/api/bots/jobs/job_1/cancel', expected: { enabled: false, ok: false } },
  { method: 'POST', url: '/api/bots/jobs/job_1/rerun', expected: { enabled: false, ok: false } },
  {
    method: 'POST',
    url: '/api/bots/jobs/job_1/continue',
    expected: { enabled: false, ok: false },
  },
  { method: 'GET', url: '/api/bots/dev/chat', expected: { enabled: false, chat: null } },
];

describe('bot WebUI routes while the layer is off', () => {
  it('answers every endpoint with a disabled payload instead of failing', async () => {
    const { app } = await setup({ enabled: false });

    for (const { method, url, expected } of BOT_ROUTES) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
      expect(res.json(), `${method} ${url}`).toMatchObject(expected);
    }
  });

  it('touches no table while the layer is off', async () => {
    // The inert promise (§17.1) is about what is *reachable*, not about what is
    // allocated: a database handle that refuses every statement proves the routes
    // answer before any repository exists. Every route is driven — the ones that
    // would otherwise prepare SQL (`/chat`, the job lists, the health probe) are
    // exactly where a missing guard would show up.
    const app = Fastify({ logger: false });
    const forbidden = new Proxy(
      {},
      {
        get() {
          throw new Error('the bot layer must not touch the database while it is off');
        },
      },
    ) as unknown as Database.Database;
    registerBotsRoutes(app, {
      db: forbidden,
      getConfig: () => ({}) as AppConfig,
      getRuntime: () => undefined,
    });
    await app.ready();

    for (const { method, url } of BOT_ROUTES) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
      expect(res.json().enabled, `${method} ${url}`).toBe(false);
    }
    await app.close();
  });
});

describe('the off payload tells the two off-states apart (§17.1)', () => {
  it('answers `configured: true` when bots: exists but is switched off', async () => {
    // The WebUI keeps its entry point in this case — the empty state that says how
    // to switch it on — so the client cannot decide from `enabled` alone.
    const { app } = await setup({
      enabled: false,
      config: { ...appConfig(), bots: { enabled: false, items: [botConfig()] } } as AppConfig,
    });

    const body = (await app.inject({ method: 'GET', url: '/api/bots' })).json();
    expect(body).toMatchObject({ enabled: false, configured: true, bots: [] });
  });

  it('answers `configured: false` when there is no bots: section at all', async () => {
    const { app } = await setup({
      enabled: false,
      config: { database: { path: './data/test.db' }, workers: [worker] } as AppConfig,
    });

    const body = (await app.inject({ method: 'GET', url: '/api/bots' })).json();
    expect(body).toMatchObject({ enabled: false, configured: false, bots: [] });
  });

  it('carries both flags in the enabled answer', async () => {
    const { app } = await setup();

    const body = (await app.inject({ method: 'GET', url: '/api/bots' })).json();
    expect(body).toMatchObject({ enabled: true, configured: true });
  });
});

describe('bot WebUI routes while the layer is on', () => {
  it('lists bots with live counts', async () => {
    const { app, jobs } = await setup();
    jobs.insert({
      id: 'job_running',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'fix the type error',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'running',
      startedAt: 1_000,
    });
    jobs.insert({
      id: 'job_done',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'git status',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'success',
      startedAt: 2_000,
    });
    jobs.update('job_done', { endedAt: 3_000, exitCode: 0, outputTail: 'PASS 7 tests\n' });

    const res = await app.inject({ method: 'GET', url: '/api/bots' });
    const body = res.json();
    expect(body.enabled).toBe(true);
    expect(body.bots).toHaveLength(1);
    expect(body.bots[0]).toMatchObject({
      id: 'dev',
      name: '小D',
      agentId: 'coder',
      workers: ['win-main'],
      running: 1,
      queued: 0,
      // The config binding is flagged as such: the settings table must not offer
      // an unlink that the next boot would silently undo.
      bindings: [{ channel: 'feishu', chatId: 'oc_123', fromConfig: true }],
    });
    // The card gets one line, never the output.
    expect(body.bots[0].lastJob).toMatchObject({
      id: 'job_done',
      progressLine: 'PASS 7 tests',
    });
  });

  it('splits the board into running and finished jobs', async () => {
    const { app, jobs } = await setup();
    for (const [id, status] of [
      ['job_live', 'running'],
      ['job_done', 'success'],
      ['job_old', 'error'],
    ] as const) {
      jobs.insert({
        id,
        botId: 'dev',
        workerId: 'win-main',
        harness: 'codex',
        prompt: 'p',
        cwd: 'E:/Code/shop',
        channel: 'feishu',
        chatId: 'oc_123',
        requestedBy: 'ou_owner',
        status,
        startedAt: id === 'job_old' ? 100 : id === 'job_done' ? 200 : 300,
      });
    }

    const body = (await app.inject({ method: 'GET', url: '/api/bots/dev' })).json();
    expect(body.bot.id).toBe('dev');
    expect(body.running.map((job: { id: string }) => job.id)).toEqual(['job_live']);
    expect(body.recent.map((job: { id: string }) => job.id)).toEqual(['job_done', 'job_old']);
    expect(body.needsApproval).toEqual([]);
  });

  it("pages one bot's job list with an exclusive startedAt cursor", async () => {
    const { app, jobs } = await setup();
    for (const [id, startedAt] of [
      ['job_a', 100],
      ['job_b', 200],
      ['job_c', 300],
    ] as const) {
      jobs.insert({
        id,
        botId: 'dev',
        workerId: 'win-main',
        harness: 'codex',
        prompt: 'p',
        cwd: 'E:/Code/shop',
        channel: 'feishu',
        chatId: 'oc_123',
        requestedBy: 'ou_owner',
        status: 'success',
        startedAt,
      });
    }

    const first = (await app.inject({ method: 'GET', url: '/api/bots/dev/jobs?limit=2' })).json();
    expect(first.jobs.map((job: { id: string }) => job.id)).toEqual(['job_c', 'job_b']);
    expect(first.hasMore).toBe(true);

    const second = (
      await app.inject({ method: 'GET', url: '/api/bots/dev/jobs?limit=2&before=200' })
    ).json();
    expect(second.jobs.map((job: { id: string }) => job.id)).toEqual(['job_a']);
    expect(second.hasMore).toBe(false);
  });

  it('renders a job summary with its task fields, degrading a bad stage log to []', async () => {
    const { app, jobs } = await setup();
    jobs.insert({
      id: 'job_task',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'fix checkout',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: 1_000,
      title: 'Fix checkout',
      rootJobId: 'job_task',
      roundNo: 1,
      timeoutMs: 30_000,
      stageLog: JSON.stringify([
        { stage: 'reading', startedAt: 10, endedAt: 20 },
        { stage: 'running tests', startedAt: 20 },
      ]),
    });

    const list = (await app.inject({ method: 'GET', url: '/api/bots/dev/jobs' })).json();
    expect(list.jobs[0]).toMatchObject({
      id: 'job_task',
      title: 'Fix checkout',
      rootJobId: 'job_task',
      round: 1,
      timeoutMs: 30_000,
      stageHistory: [
        { stage: 'reading', startedAt: 10, endedAt: 20 },
        { stage: 'running tests', startedAt: 20 },
      ],
    });

    const detail = (await app.inject({ method: 'GET', url: '/api/bots/jobs/job_task' })).json();
    expect(detail.job).toMatchObject({ title: 'Fix checkout', round: 1, timeoutMs: 30_000 });

    // A truncated/foreign JSON value must not break the board.
    jobs.update('job_task', { stageLog: 'not json' });
    const after = (await app.inject({ method: 'GET', url: '/api/bots/jobs/job_task' })).json();
    expect(after.job.stageHistory).toEqual([]);
  });

  it('serves a job detail with the far-side command line', async () => {
    const { app, jobs } = await setup();
    jobs.insert({
      id: 'job_1',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'claude',
      prompt: 'run the suite',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: 1_000,
    });

    const body = (await app.inject({ method: 'GET', url: '/api/bots/jobs/job_1' })).json();
    expect(body.enabled).toBe(true);
    expect(body.botId).toBe('dev');
    expect(body.job.prompt).toBe('run the suite');
    // Built by the same formatter the plane dispatches with (§7.2).
    expect(body.job.command).toContain('--harness claude');
    expect(body.job.command).toContain('--prompt-file -');
    expect(body.job.spilled).toBe(false);

    // A rerun is the next round of the same task: the detail carries the family,
    // newest first, so the card follows the task instead of freezing on round 1.
    jobs.insert({
      id: 'job_2',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'claude',
      prompt: 'run the suite',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: 2_000,
      rootJobId: 'job_1',
      roundNo: 2,
    });
    const withFamily = (await app.inject({ method: 'GET', url: '/api/bots/jobs/job_1' })).json();
    expect(withFamily.family.map((job: { id: string }) => job.id)).toEqual(['job_2', 'job_1']);
    expect(withFamily.family[0].round).toBe(2);
  });

  it('pages the output through the plane', async () => {
    const { app, jobs } = await setup();
    jobs.insert({
      id: 'job_1',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'p',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: 1_000,
    });
    jobs.update('job_1', { outputHead: 'line one\nline two\n', status: 'success' });

    const first = (
      await app.inject({ method: 'GET', url: '/api/bots/jobs/job_1/output?offset=0&limit=9' })
    ).json();
    expect(first.text).toBe('line one\n');
    expect(first.eof).toBe(false);

    const second = (
      await app.inject({
        method: 'GET',
        url: `/api/bots/jobs/job_1/output?offset=${first.nextOffset}&limit=1024`,
      })
    ).json();
    expect(second.text).toContain('line two');
    expect(second.eof).toBe(true);
  });

  it('stops a job through the plane', async () => {
    const transport = new FakeTransport({ hang: true });
    const { app, jobs } = await setup({ transport });
    jobs.insert({
      id: 'job_live',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'p',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: 1_000,
    });

    const body = (
      await app.inject({ method: 'POST', url: '/api/bots/jobs/job_live/cancel' })
    ).json();
    expect(body.ok).toBe(true);
    expect(body.cancelled).toBe(true);
    expect(jobs.findById('job_live')?.status).toBe('cancelled');
  });

  it('reruns a finished job as a new dispatch', async () => {
    const { app, jobs } = await setup();
    jobs.insert({
      id: 'job_done',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'git status',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'success',
      startedAt: 1_000,
      title: 'Git status',
      rootJobId: 'job_done',
      sessionId: 'sess_panel',
    });

    const body = (
      await app.inject({ method: 'POST', url: '/api/bots/jobs/job_done/rerun' })
    ).json();
    expect(body.ok).toBe(true);
    expect(body.jobId).not.toBe('job_done');
    // The wake runs in the conversation the job belongs to; without it the panel
    // button would dispatch a job nothing ever reports back on.
    expect(body.notify).toBe(true);
    const rerun = jobs.findById(body.jobId);
    expect(rerun?.session_id).toBe('sess_panel');
    expect(rerun?.prompt).toBe('git status');
    // A rerun is not a resume: the new job starts a fresh harness session.
    expect(rerun?.session_ref).toBeNull();
    // …but it is the next round of the same task, named after the task itself
    // (the round is a badge on the card, not a suffix that grows every round).
    expect(rerun?.root_job_id).toBe('job_done');
    expect(rerun?.round_no).toBe(2);
    expect(rerun?.title).toBe('Git status');
  });

  it('refuses to continue a job that has no session, and continues one that has', async () => {
    const { app, jobs } = await setup();
    jobs.insert({
      id: 'job_nosession',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'p',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'success',
      startedAt: 1_000,
    });
    const refused = await app.inject({
      method: 'POST',
      url: '/api/bots/jobs/job_nosession/continue',
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('no_session');

    jobs.insert({
      id: 'job_session',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'p',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'success',
      startedAt: 2_000,
      title: 'Investigate the flake',
      rootJobId: 'job_session',
    });
    jobs.update('job_session', { sessionRef: '019a-session' });

    const body = (
      await app.inject({ method: 'POST', url: '/api/bots/jobs/job_session/continue' })
    ).json();
    expect(body.ok).toBe(true);
    // No session on the row and none named by the caller: the panel is told not
    // to expect a push instead of waiting for a wake that cannot happen.
    expect(body.notify).toBe(false);
    expect(jobs.findById(body.jobId)?.session_ref).toBe('019a-session');
    expect(jobs.findById(body.jobId)).toMatchObject({ root_job_id: 'job_session', round_no: 2 });
    expect(jobs.findById(body.jobId)?.title).toContain('Investigate the flake');
  });

  it('binds and unbinds a chat, and keeps the config binding flagged', async () => {
    const { app, runtime } = await setup();

    const bind = await app.inject({
      method: 'POST',
      url: '/api/bots/dev/bindings',
      payload: { channel: 'qq', chatId: 'group_1' },
    });
    expect(bind.json().ok).toBe(true);
    expect(runtime?.botRepository.findBinding('qq', 'group_1')?.bot_id).toBe('dev');

    const list = (await app.inject({ method: 'GET', url: '/api/bots/bindings' })).json();
    expect(list.bindings).toEqual(
      expect.arrayContaining([
        { botId: 'dev', channel: 'feishu', chatId: 'oc_123', fromConfig: true },
        { botId: 'dev', channel: 'qq', chatId: 'group_1', fromConfig: false },
      ]),
    );

    const unlink = await app.inject({
      method: 'DELETE',
      url: '/api/bots/dev/bindings/qq/group_1',
    });
    expect(unlink.json().ok).toBe(true);
    expect(runtime?.botRepository.findBinding('qq', 'group_1')).toBeUndefined();

    // Scoped by bot: another bot's binding is "not found", not silently removed.
    const wrongBot = await app.inject({
      method: 'DELETE',
      url: '/api/bots/other/bindings/feishu/oc_123',
    });
    expect(wrongBot.statusCode).toBe(404);
    expect(runtime?.botRepository.findBinding('feishu', 'oc_123')).toBeDefined();
  });

  it('binds a bot to a whole channel from the settings form', async () => {
    const { app, runtime } = await setup();

    const bind = await app.inject({
      method: 'POST',
      url: '/api/bots/dev/bindings',
      payload: { channel: 'qq', chatId: '*' },
    });
    expect(bind.json().ok).toBe(true);
    expect(runtime?.botRepository.findBinding('qq', '*')?.bot_id).toBe('dev');

    const list = (await app.inject({ method: 'GET', url: '/api/bots/bindings' })).json();
    expect(list.bindings).toEqual(
      expect.arrayContaining([{ botId: 'dev', channel: 'qq', chatId: '*', fromConfig: false }]),
    );
  });

  it('binds and unbinds an account-scoped channel key, and rejects invalid keys', async () => {
    const { app, runtime } = await setup();

    const bind = await app.inject({
      method: 'POST',
      url: '/api/bots/dev/bindings',
      payload: { channel: 'telegram:sales', chatId: '123' },
    });
    expect(bind.json().ok).toBe(true);
    expect(runtime?.botRepository.findBinding('telegram:sales', '123')?.bot_id).toBe('dev');

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/bots/dev/bindings',
      payload: { channel: 'slack:sales', chatId: '123' },
    });
    expect(invalid.statusCode).toBe(400);

    const unlink = await app.inject({
      method: 'DELETE',
      url: '/api/bots/dev/bindings/telegram%3Asales/123',
    });
    expect(unlink.json().ok).toBe(true);
    expect(runtime?.botRepository.findBinding('telegram:sales', '123')).toBeUndefined();
  });

  it('stops listing a binding the config no longer carries', async () => {
    const { app, runtime } = await setup();

    // The reported symptom: the chat was removed from `bots.items[].channels` and
    // the settings table kept showing it as a row flagged `fromConfig: false` —
    // the API recomputed provenance from the file instead of reading the row, so
    // it described a binding the config had already released.
    runtime!.reload(appConfig([botConfig({ channels: [{ channel: 'qq', chat: 'group_1' }] })]));

    const list = (await app.inject({ method: 'GET', url: '/api/bots/bindings' })).json();
    expect(list.bindings).toEqual([
      { botId: 'dev', channel: 'qq', chatId: 'group_1', fromConfig: true },
    ]);
  });

  it('probes a worker over the health endpoint', async () => {
    const transport = new FakeTransport({
      lines: ['v22.4.0', 'OMA-HEALTH-ok-node', 'codex-cli 0.9', 'OMA-HEALTH-ok-codex'],
      exitCode: 0,
    });
    const { app, runtime } = await setup({ transport });

    const body = (
      await app.inject({ method: 'POST', url: '/api/bots/workers/win-main/health' })
    ).json();
    expect(body.ok).toBe(true);
    expect(body.probe.status).toBe('ok');
    expect(body.probe.nodeVersion).toBe('v22.4.0');
    expect(body.probe.harnesses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ harness: 'codex', present: true }),
        expect.objectContaining({ harness: 'claude', present: false }),
      ]),
    );
    // The verdict was persisted, which is what the settings table reads back.
    expect(runtime?.workerRepository.findById('win-main')?.status).toBe('ok');

    const workers = (await app.inject({ method: 'GET', url: '/api/bots/workers' })).json();
    expect(workers.workers).toEqual([
      expect.objectContaining({ id: 'win-main', status: 'ok', harnesses: ['codex', 'claude'] }),
    ]);
  });

  it('resolves the bot chat to the newest transcript of a bound IM chat', async () => {
    const { app, db } = await setup();
    db.prepare(
      `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
       VALUES ('s_1', 'c_1', 'u', NULL, 'feishu', 'oc_123', '修类型错误', '1000', '2000')`,
    ).run();
    // Unbound chat: the panel must not pick it up.
    db.prepare(
      `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
       VALUES ('s_2', 'c_2', 'u', NULL, 'feishu', 'oc_other', '别的群', '1000', '9000')`,
    ).run();

    const body = (await app.inject({ method: 'GET', url: '/api/bots/dev/chat' })).json();
    expect(body.chat).toMatchObject({ sessionId: 's_1', channel: 'feishu', chatId: 'oc_123' });
  });

  it('orders across bindings by parsed epoch ms, not by `Number()`', async () => {
    // `sessions.updated_at` is TEXT and app code writes ISO-8601 into it as well as
    // SQLite's bare-millis default: `Number('2023-11-14T22:13:20.000Z')` is NaN, so
    // a numeric comparison silently keeps whichever binding it happened to read
    // first (and serialises `updatedAt: null`).
    const { app, db } = await setup({
      items: [
        botConfig({
          channels: [
            { channel: 'feishu', chat: 'oc_123' },
            { channel: 'qq', chat: 'g:1' },
          ],
        }),
      ],
    });
    db.prepare(
      `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
       VALUES ('s_feishu', 'c_1', 'u', NULL, 'feishu', 'oc_123', '较早的飞书群', '1000', '2023-11-14T22:13:20.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
       VALUES ('s_qq', 'c_2', 'u', NULL, 'qq', 'g:1', '新的 QQ 群', '1000', '1700000001000')`,
    ).run();

    const body = (await app.inject({ method: 'GET', url: '/api/bots/dev/chat' })).json();
    expect(body.chat).toMatchObject({
      sessionId: 's_qq',
      channel: 'qq',
      updatedAt: 1_700_000_001_000,
    });
  });

  it('resolves the bot chat for an account-scoped session and for a base binding fallback', async () => {
    // Base-channel binding matches an account-scoped session row.
    const { app: baseApp, db: baseDb } = await setup({
      items: [botConfig({ channels: [{ channel: 'telegram', chat: '123' }] })],
    });
    baseDb
      .prepare(
        `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
         VALUES ('s_tg', 'telegram:sales:123', 'u', NULL, 'telegram:sales', '123', '销售对话', '1000', '2000')`,
      )
      .run();
    const baseBody = (await baseApp.inject({ method: 'GET', url: '/api/bots/dev/chat' })).json();
    expect(baseBody.chat?.sessionId).toBe('s_tg');

    // An account-scoped binding only sees its own account's session rows.
    const { app: accountApp, db: accountDb } = await setup({
      items: [botConfig({ channels: [{ channel: 'telegram:support', chat: '123' }] })],
    });
    accountDb
      .prepare(
        `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
         VALUES ('s_sales', 'c_1', 'u', NULL, 'telegram:sales', '123', '销售', '1000', '3000')`,
      )
      .run();
    accountDb
      .prepare(
        `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
         VALUES ('s_support', 'c_2', 'u', NULL, 'telegram:support', '123', '客服', '1000', '2000')`,
      )
      .run();
    // s_sales is newer but must not be picked for the support-scoped bot.
    const scoped = (await accountApp.inject({ method: 'GET', url: '/api/bots/dev/chat' })).json();
    expect(scoped.chat?.sessionId).toBe('s_support');
  });

  it('reports a bot with no IM binding as having no chat to show', async () => {
    const { app, db } = await setup({
      items: [botConfig({ channels: [{ channel: 'webui', chat: '*' }] })],
    });
    db.prepare(
      `INSERT INTO sessions (id, chat_id, user_id, project_id, channel, external_chat_id, created_at, updated_at)
       VALUES ('s_1', 'c_1', 'u', NULL, 'feishu', 'oc_123', '1000', '2000')`,
    ).run();

    const body = (await app.inject({ method: 'GET', url: '/api/bots/dev/chat' })).json();
    expect(body.chat).toBeNull();
  });

  it('answers 404 for an unknown bot or job', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/bots/nope' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/bots/jobs/job_x' })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'POST', url: '/api/bots/jobs/job_x/cancel' })).statusCode,
    ).toBe(404);
  });
});
