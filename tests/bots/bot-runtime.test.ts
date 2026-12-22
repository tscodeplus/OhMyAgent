/**
 * `createBotRuntime` — the bot layer's boot (MyDocs/BOT_FEATURE_PLAN.md §5.1, §7.5, §17.1).
 *
 * This is the seam `bootstrap()` mounts through one guarded block, so the tests
 * are about the three jobs that may only happen once:
 *
 *  - **config → registry sync**, including the promise that a binding the file
 *    does not list survives a restart (the WebUI claims chats into this table);
 *  - **the cross-reference check** that fails at boot with both ids named, rather
 *    than at the first message with a wrong persona;
 *  - **the boot sweep**, which is the only thing that turns rows from a killed
 *    process into `orphaned` — and the graceful stop, which must not relabel them
 *    `cancelled`, because nobody cancelled them.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import pino from 'pino';
import type Database from 'better-sqlite3';
import type { AppConfig, BotConfig, WorkerConfig } from '../../src/app/types';
import { openDatabase } from '../../src/memory/db';
import { BotRepository } from '../../src/memory/repositories/bot-repository';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';
import {
  createBotRuntime,
  createJobUpdates,
  type BotWorkerTurn,
} from '../../src/app/composers/bot-runtime';
import { PolicyCenterImpl } from '../../src/policy/policy-center';
import { ToolVisibilityPolicyImpl } from '../../src/policy/tool-visibility';
import type { AgentPolicyScope } from '../../src/policy/types';
import { CronDeliveryRegistry } from '../../src/cron/delivery-registry';
import { FakeTransport } from './fake-transport';

// The wake's model pinning is wiring, not resolution: `resolveModelRef` itself is
// covered by the chat-route tests, and a real ref needs a registered provider.
vi.mock('../../src/agent/model-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/model-resolver')>();
  return {
    ...actual,
    resolveModelRef: vi.fn((ref: string) => ({
      provider: ref.split('/')[0],
      id: ref.split('/')[1],
    })),
  };
});

const silentLogger = pino({ level: 'silent' });

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  vi.restoreAllMocks();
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
  harnesses: ['codex', 'claude'],
  workspace_roots: ['E:/Code'],
};

function bot(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'dev',
    name: '小D',
    agent: 'coder',
    persona_append: 'dispatch heavy work with worker_run',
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

function config(options: { enabled?: boolean; items?: BotConfig[] } = {}): AppConfig {
  return {
    database: { path: './data/test.db' },
    workers: [worker],
    bots: { enabled: options.enabled ?? true, items: options.items ?? [bot()] },
  } as unknown as AppConfig;
}

function openMemoryDb(): Database.Database {
  const db = openDatabase(':memory:');
  cleanups.push(() => {
    db.close();
  });
  return db;
}

function build(
  options: {
    config?: AppConfig;
    db?: Database.Database;
    transport?: FakeTransport;
    jobDelivery?: CronDeliveryRegistry;
    policyCenter?: PolicyCenterImpl;
    services?: Record<string, unknown>;
  } = {},
) {
  const db = options.db ?? openMemoryDb();
  const transport = options.transport;
  const jobDelivery = options.jobDelivery;
  const runtime = createBotRuntime({
    config: options.config ?? config(),
    db,
    logger: silentLogger,
    resolveAgent: (agentId) => (agentId === 'coder' ? { id: 'coder' } : undefined),
    policyCenter: options.policyCenter,
    getServices: () => (options.services as never) ?? undefined,
    ...(transport ? { transport } : {}),
    ...(jobDelivery ? { jobDelivery } : {}),
  });
  if (runtime) cleanups.push(async () => runtime.shutdown());
  return { db, runtime, transport };
}

/**
 * The real policy gate, on the default `policy.mode: balanced`.
 *
 * The stub implementations around it are the ones the worker tools never reach:
 * `worker_run` reads no file and composes no command line, so visibility is the
 * only decision the call has to pass.
 */
function balancedPolicyCenter(): PolicyCenterImpl {
  return new PolicyCenterImpl({
    mode: 'balanced',
    toolVisibility: new ToolVisibilityPolicyImpl(),
    pathAccess: {
      check: () => ({ allowed: true }),
      getEffectiveRoots: () => ({ readRoots: [], writeRoots: [] }),
    },
    shellExecution: {
      evaluate: async () => ({ allowed: true, requiresApproval: false, risk: 'low' as const }),
    },
    approvalResolution: {
      checkReuse: async () => ({ canReuse: false }),
      recordDecision: async () => undefined,
    },
    agentInheritance: { deriveChildScope: (parent) => parent },
  });
}

function botPolicyScope(): AgentPolicyScope {
  return {
    toolsProfile: 'full',
    readRoots: [],
    writeRoots: [],
    deniedPatterns: [],
    shellExecMode: 'balanced',
    sessionApprovals: [],
    appApprovals: [],
    readOnly: false,
    computerUseEnabled: false,
    policyMode: 'balanced',
  };
}

/** The turn facts the agent factory hands `workerToolsFor` (§9.4, §8). */
function botTurn(overrides: Partial<BotWorkerTurn> = {}): BotWorkerTurn {
  return {
    sessionId: 'feishu:oc_123',
    messageId: 'om_trigger',
    channel: 'feishu',
    chatId: 'oc_123',
    agentId: 'coder',
    policyScope: botPolicyScope(),
    ...overrides,
  };
}

/** A minimal channel client: records what the bot runtime hands it. */
function deliveryClient(): {
  registry: CronDeliveryRegistry;
  updates: Array<Record<string, unknown>>;
} {
  const updates: Array<Record<string, unknown>> = [];
  const registry = new CronDeliveryRegistry();
  registry.register('qq', {
    async deliver() {},
    async deliverJobUpdate(params) {
      updates.push(params as unknown as Record<string, unknown>);
    },
  });
  registry.register('feishu', {
    async deliver() {},
    async deliverNotice(params) {
      updates.push(params as unknown as Record<string, unknown>);
    },
  });
  return { registry, updates };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('createBotRuntime while the layer is off', () => {
  it('returns undefined and never touches the database', () => {
    // A database handle that fails on any statement: reaching it proves a read.
    const untouched = {
      prepare: () => {
        throw new Error('the bot layer must not read the database while disabled');
      },
    } as unknown as Database.Database;

    const disabled = createBotRuntime({
      config: config({ enabled: false }),
      db: untouched,
      logger: silentLogger,
      resolveAgent: () => ({ id: 'coder' }),
      policyCenter: undefined,
      getServices: () => undefined,
    });
    expect(disabled).toBeUndefined();

    const absent = createBotRuntime({
      config: { database: { path: './data/test.db' } } as AppConfig,
      db: untouched,
      logger: silentLogger,
      resolveAgent: () => ({ id: 'coder' }),
      policyCenter: undefined,
      getServices: () => undefined,
    });
    expect(absent).toBeUndefined();
  });
});

describe('createBotRuntime registry sync', () => {
  it('materialises bots, bindings and workers from config.yaml', () => {
    const { db, runtime } = build();
    const bots = new BotRepository(db);

    expect(runtime).toBeDefined();
    expect(bots.findById('dev')).toMatchObject({
      id: 'dev',
      name: '小D',
      agent_id: 'coder',
      memory_scope: 'bot:dev',
    });
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
    const workers = db.prepare('SELECT * FROM workers').all() as Array<Record<string, unknown>>;
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({
      id: 'win-main',
      port: 8022,
      ssh_user: 'ThinkPad',
      harnesses: '["codex","claude"]',
    });
  });

  it('keeps a binding the config no longer lists (WebUI-claimed chats survive)', () => {
    const db = openMemoryDb();
    // A chat claimed from the inbox in a previous run (§16.6).
    new BotRepository(db).upsert({
      id: 'dev',
      name: '小D',
      agentId: 'coder',
      memoryScope: 'bot:dev',
    });
    new BotRepository(db).bind({ channel: 'telegram', chatId: '777', botId: 'dev' });

    const { runtime } = build({ db });

    expect(runtime!.router.resolve('telegram', '777')?.id).toBe('dev');
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
  });

  it('drops the binding of a chat the config no longer lists, so the router misses it', () => {
    const { db, runtime } = build();
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');

    // `bots.items[].channels` loses one chat and gains another — the config-level
    // edit the production install reported: the row used to survive it, and the
    // chat kept routing to the bot while the API said it was not from the config.
    runtime!.reload(config({ items: [bot({ channels: [{ channel: 'qq', chat: 'group_1' }] })] }));

    const bindings = new BotRepository(db);
    expect(bindings.findBinding('feishu', 'oc_123')).toBeUndefined();
    expect(runtime!.router.resolve('feishu', 'oc_123')).toBeUndefined();
    // The chat the file still lists is bound, and as a config row: the sync owns
    // what it writes, which is why it could reclaim the other one.
    expect(bindings.findBinding('qq', 'group_1')).toMatchObject({
      bot_id: 'dev',
      source: 'config',
    });
    expect(runtime!.router.resolve('qq', 'group_1')?.id).toBe('dev');
  });

  it('brings a chat the config lists again back as a config-sourced binding', () => {
    const { db, runtime } = build();
    runtime!.reload(config({ items: [bot({ channels: [] })] }));
    expect(new BotRepository(db).findBinding('feishu', 'oc_123')).toBeUndefined();

    runtime!.reload(config());

    // Re-inserted, not resurrected: the row is a fresh config binding with its
    // provenance intact, so a later removal can reclaim it again.
    expect(new BotRepository(db).findBinding('feishu', 'oc_123')).toMatchObject({
      bot_id: 'dev',
      source: 'config',
    });
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
  });

  it('keeps a human-claimed binding across a reload and a restart', () => {
    const db = openMemoryDb();
    const { runtime } = build({ db });
    // Claimed from the inbox (§16.6) after boot: no `bots.items[].channels` entry.
    runtime!.botRepository.bind({ channel: 'telegram', chatId: '777', botId: 'dev' });
    expect(runtime!.botRepository.findBinding('telegram', '777')?.source).toBe('user');

    runtime!.reload(
      config({ items: [bot({ channels: [{ channel: 'feishu', chat: 'oc_123' }] })] }),
    );
    expect(runtime!.router.resolve('telegram', '777')?.id).toBe('dev');

    // A restart is a second runtime over the same database, running the same sync.
    const restarted = build({ db });
    expect(restarted.runtime!.router.resolve('telegram', '777')?.id).toBe('dev');
    expect(new BotRepository(db).findBinding('telegram', '777')).toMatchObject({
      bot_id: 'dev',
      source: 'user',
    });
  });

  it('fails at boot, naming both ids, when a bot points at an unknown agent', () => {
    const db = openMemoryDb();
    expect(() =>
      createBotRuntime({
        config: config({ items: [bot({ id: 'dev', agent: 'ghost-agent' })] }),
        db,
        logger: silentLogger,
        resolveAgent: () => undefined,
        policyCenter: undefined,
        getServices: () => undefined,
      }),
    ).toThrow(/dev.*ghost-agent/s);
  });

  it('fails at boot when a bot names a worker that is not in `workers:`', () => {
    const db = openMemoryDb();
    expect(() =>
      createBotRuntime({
        config: config({ items: [bot({ id: 'dev', workers: ['ghost-worker'] })] }),
        db,
        logger: silentLogger,
        resolveAgent: () => ({ id: 'coder' }),
        policyCenter: undefined,
        getServices: () => undefined,
      }),
    ).toThrow(/dev.*ghost-worker/s);
  });
});

describe('createBotRuntime boot sweep and shutdown', () => {
  function seedRunning(db: Database.Database, id = 'job_stale'): void {
    new WorkerJobRepository(db).insert({
      id,
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'running',
    });
  }

  it('marks jobs left running by a previous process as orphaned at boot', () => {
    const db = openMemoryDb();
    seedRunning(db);

    build({ db });

    const row = new WorkerJobRepository(db).findById('job_stale');
    expect(row?.status).toBe('orphaned');
    expect(row?.ended_at).not.toBeNull();
  });

  it('owes a notice for a row a previous process left running', () => {
    // The process died mid-job: nobody was ever told how it ended. `pending` is
    // what makes the next boot report the interruption instead of sweeping it.
    const db = openMemoryDb();
    seedRunning(db, 'job_interrupted');

    build({ db });

    const row = new WorkerJobRepository(db).findById('job_interrupted');
    expect(row?.status).toBe('orphaned');
    expect(row?.wake_state).toBe('pending');
  });

  it('wakes with the model and reasoning level pinned in the chat input', async () => {
    // The pin lives on the session, put there by the WebUI chat route. A wake that
    // re-reads nothing runs on the agent's default model — the thread silently
    // switches models right after "background job finished", which is what an
    // operator sees as "my pick did not stick".
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    repo.insert({
      id: 'job_pinned',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'scan PATH',
      cwd: 'E:/Code/shop',
      channel: 'webui',
      chatId: 'webui:p1',
      requestedBy: 'user',
      startedAt: Date.now() - 60_000,
      sessionId: 'webui:s1',
    });
    repo.update('job_pinned', { status: 'success', endedAt: Date.now() - 30_000 });
    repo.markWake('job_pinned', 'pending');

    const execute = vi.fn(async (_text: string, _options?: Record<string, unknown>) => ({
      state: {
        messages: [{ role: 'assistant', content: [{ type: 'text', text: 'finished, all green' }] }],
      },
    }));
    build({
      db,
      services: {
        agentService: {
          isTurnActive: () => false,
          notifyRunning: () => false,
          execute,
          getSessionModel: () => 'subq/subq-savant-1.4',
          getSessionReasoningLevel: () => 'high',
        },
      },
    }).runtime!.recoverWakes();

    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    expect(execute.mock.calls[0][1]).toMatchObject({
      sessionId: 'webui:s1',
      model: { provider: 'subq', id: 'subq-savant-1.4' },
      reasoningLevel: 'high',
    });
    await vi.waitFor(() => expect(repo.findById('job_pinned')?.wake_state).toBe('woken'));
  });

  it('delivers the notices a previous process left pending, and only those', async () => {
    const db = openMemoryDb();
    // A settled job nobody was told about.
    const repo = new WorkerJobRepository(db);
    repo.insert({
      id: 'job_pending',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'scan PATH',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: Date.now() - 60_000,
      sessionId: 'feishu:oc_123',
    });
    repo.update('job_pending', { status: 'success', endedAt: Date.now() - 30_000 });
    repo.markWake('job_pending', 'pending');
    // An already answered one, and a pre-v44 one.
    repo.insert({
      id: 'job_woken',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'x',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: Date.now() - 60_000,
      sessionId: 'feishu:oc_123',
    });
    repo.update('job_woken', { status: 'success', endedAt: Date.now() - 30_000 });
    repo.markWake('job_woken', 'woken', 'answered');

    const { runtime } = build({ db });
    runtime!.recoverWakes();
    await vi.waitFor(() => {
      expect(repo.findById('job_pending')?.wake_state).not.toBe('pending');
    });

    // `getServices()` is undefined in this harness, so the wake turn cannot run —
    // what matters is that the recovery *reached* this row and recorded the attempt
    // instead of leaving it pending forever.
    expect(repo.findById('job_pending')?.wake_state).toBe('failed');
    expect(repo.findById('job_pending')?.wake_note).toBe('turn');
    expect(repo.findById('job_woken')?.wake_note).toBe('answered');
  });

  it('retires a pending notice that is too old to deliver', async () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    repo.insert({
      id: 'job_old',
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'x',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      startedAt: 1_000,
      sessionId: 'feishu:oc_123',
    });
    repo.update('job_old', { status: 'success', endedAt: 2_000 });
    repo.markWake('job_old', 'pending');

    const { runtime } = build({ db });
    runtime!.recoverWakes();

    // A week-old notice would wake a conversation nobody is holding any more.
    expect(repo.findById('job_old')).toMatchObject({
      wake_state: 'skipped',
      wake_note: 'stale',
    });
  });

  it('marks this process’s live jobs orphaned on shutdown, not cancelled', async () => {
    const db = openMemoryDb();
    const { runtime } = build({ db });
    seedRunning(db);

    await runtime!.shutdown();

    const row = new WorkerJobRepository(db).findById('job_stale');
    // Nobody cancelled it: the gateway stopped. The distinction is what tells the
    // user to look for the process on the worker instead of looking for a click.
    expect(row?.status).toBe('orphaned');
    expect(row?.ended_at).not.toBeNull();
  });
});

describe('createBotRuntime worker tools', () => {
  it('builds the six worker tools per bot, one adapter per turn', () => {
    const { runtime } = build();

    const tools = runtime!.workerToolsFor('dev', botTurn());
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'worker_cancel',
      'worker_exec',
      'worker_health',
      'worker_output',
      'worker_run',
      'worker_status',
    ]);
    // The definitions are per bot id; the tools are not, because each one closes
    // over the turn that will call it (see BotWorkerTurn).
    expect(runtime!.workerToolsFor('dev', botTurn())).not.toBe(tools);
  });

  it('executes worker_run through the real adapter with the turn’s identity', async () => {
    // The regression this pins: the adapter used to be built with no context
    // overrides, so every call carried `DEFAULT_POLICY_SCOPE` — no `botLayer` key,
    // so the policy gate denied `worker_*` under any mode but `bypass` — and the
    // audit row said `channel='unknown'` with a null trigger message.
    const db = openMemoryDb();
    const policyCenter = balancedPolicyCenter();
    const { runtime } = build({
      db,
      policyCenter,
      transport: new FakeTransport({ lines: ['ok'], exitCode: 0 }),
    });
    const turn = botTurn({ policyScope: { ...botPolicyScope(), botLayer: true } });
    // What the agent factory writes for a bot turn (§9.4).
    runtime!.requesterIdentity.remember('feishu:oc_123', 'ou_operator');

    const run = runtime!.workerToolsFor('dev', turn).find((tool) => tool.name === 'worker_run')!;
    const result = await run.execute('call-1', {
      harness: 'codex',
      title: 'Run the tests',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
      wait: true,
      timeout_ms: 60_000,
    });

    // Allowed under balanced (the default `policy.mode`)…
    expect(result.isError).toBe(false);
    // …and the row records who asked, from where, and which message opened the
    // window — the three things the chat push and `/bot kill --all` key on.
    const row = new WorkerJobRepository(db).findById(result.details.jobId);
    expect(row).toMatchObject({
      requested_by: 'ou_operator',
      channel: 'feishu',
      chat_id: 'oc_123',
      trigger_msg: 'om_trigger',
    });
  });

  it('denies the same tool through the same policy centre without the bot scope', async () => {
    const db = openMemoryDb();
    const policyCenter = balancedPolicyCenter();
    const { runtime } = build({ db, policyCenter });
    // A scope the router never marked as a bot chat — what any other turn carries.
    const guest = botTurn({ policyScope: botPolicyScope() });

    const run = runtime!.workerToolsFor('dev', guest).find((tool) => tool.name === 'worker_run')!;
    const result = await run.execute('call-1', {
      harness: 'codex',
      title: 'Run the tests',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
    });

    // The policy hook refuses before the definition runs (the adapter reports a
    // blocked call as text, not as `isError`), and nothing was dispatched.
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('worker_run');
    expect(text).toContain('not available');
    expect(db.prepare('SELECT * FROM worker_jobs').all()).toEqual([]);
  });
});

describe('createBotRuntime job delivery', () => {
  const CODEX_LINES = ['{"id":"1","msg":{"type":"agent_message","message":"done"}}'];

  it('pushes progress and the completion card through the channel’s client', async () => {
    const { registry, updates } = deliveryClient();
    const { runtime } = build({
      transport: new FakeTransport({ lines: CODEX_LINES }),
      jobDelivery: registry,
    });

    const result = await runtime!.plane.run({
      botId: 'dev',
      harness: 'codex',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
      channel: 'qq',
      chatId: 'g:123',
      requestedBy: 'ou_owner',
      triggerMsg: 'om_trigger',
      wait: true,
    });
    expect(result.status).toBe('success');

    // One progress line plus the completion, both addressed as passive replies:
    // the trigger message that opened QQ's window travels with each of them (§8).
    // The completion push is queued behind the job (a chat message may never
    // backpressure one), so it lands just after the row settles.
    await waitFor(() => updates.some((update) => update.phase === 'final'));
    expect(updates.map((update) => update.phase)).toEqual(['progress', 'final']);
    const completion = updates[updates.length - 1];
    expect(completion).toMatchObject({
      chatId: 'g:123',
      jobId: result.jobId,
      mode: 'passive',
      triggerMsgId: 'om_trigger',
    });
    expect(String(completion.text)).toContain('success');
  });

  it('sends a start line and the result on a channel that only has the plain-text notice', async () => {
    const { registry, updates } = deliveryClient();
    const { runtime } = build({
      transport: new FakeTransport({ lines: CODEX_LINES }),
      jobDelivery: registry,
    });

    await runtime!.plane.run({
      botId: 'dev',
      harness: 'codex',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      wait: true,
    });

    // `deliverNotice` is chat text, not a card: §18 gives it the start line and
    // the result, not a line every 3 s.
    await waitFor(() => updates.length >= 2);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ chatId: 'oc_123' });
    expect(String(updates[0].text)).toContain('Task started');
    expect(String(updates[1].text)).toContain('success');
  });

  it('reports nothing when no delivery registry was supplied', async () => {
    const { runtime } = build({ transport: new FakeTransport({ lines: CODEX_LINES }) });
    const result = await runtime!.plane.run({
      botId: 'dev',
      harness: 'codex',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      wait: true,
    });

    // The job still ran and settled; only the chat push is absent.
    expect(result.status).toBe('success');
  });
});

describe('the per-job chat sink', () => {
  /** A QQ client (card) and the per-job sink built over it. */
  function qqSink(onFinished?: (jobId: string) => void) {
    const updates: Array<Record<string, unknown>> = [];
    const registry = new CronDeliveryRegistry();
    registry.register('qq', {
      async deliver() {},
      async deliverJobUpdate(params) {
        updates.push(params as unknown as Record<string, unknown>);
      },
    });
    const sink = createJobUpdates(
      registry,
      silentLogger,
      onFinished,
    )({
      jobId: 'job_7f3a',
      botId: 'dev',
      sessionId: 'qq:g:123',
      workerId: 'win-main',
      harness: 'codex',
      channel: 'qq',
      chatId: 'g:123',
      triggerMsg: 'om_trigger',
      startedAt: Date.now(),
      title: 'Run the tests',
      rootJobId: 'job_7f3a',
      round: 1,
    })!;
    return { sink, updates };
  }

  it('wakes the dispatching conversation once, after the completion', async () => {
    const woken: string[] = [];
    const { sink } = qqSink((jobId) => woken.push(jobId));

    const progress = (line: string): void => {
      void sink({
        jobId: 'job_7f3a',
        phase: 'running',
        line,
        elapsedMs: 1_000,
      });
    };
    progress('reading');
    await sink({
      jobId: 'job_7f3a',
      phase: 'finished',
      line: 'done',
      elapsedMs: 2_000,
      status: 'success',
      exitCode: 0,
    });

    // Progress is not a completion: one wake, on the completion alone.
    expect(woken).toEqual(['job_7f3a']);
  });

  it('spends the passive window on start, three milestones and the completion', async () => {
    // QQ allows five messages inside the passive window (§8). §18 fills them as
    // start + at most three milestones + result: the hundredth progress line is
    // not worth one of them.
    const { sink, updates } = qqSink();
    const stage = (i: number, from: number, to: number) =>
      Array.from({ length: i + 1 }, (_, n) =>
        n === i
          ? { stage: `stage ${i + 1}`, startedAt: from, endedAt: to }
          : { stage: `stage ${n + 1}`, startedAt: n * 10_000, endedAt: (n + 1) * 10_000 },
      );

    // The first lifecycle tick is the start line.
    await sink({
      jobId: 'job_7f3a',
      phase: 'running',
      kind: 'state',
      line: 'Run the tests',
      elapsedMs: 0,
      status: 'queued',
    });
    // Each later update closes a stage: 62 s, then 250 s, then 500 s, then 800 s.
    // The first three are milestones (>= 60 s, >= 3 min apart, max 3); the
    // fourth is dropped by the cap.
    const ends = [62_000, 250_000, 500_000, 800_000];
    let opened = 0;
    for (let i = 0; i < ends.length; i += 1) {
      const from = opened;
      opened = ends[i]!;
      await sink({
        jobId: 'job_7f3a',
        phase: 'running',
        line: `stage ${i + 1}`,
        elapsedMs: ends[i]!,
        stageHistory: stage(i, from, ends[i]!),
      });
    }
    await sink({
      jobId: 'job_7f3a',
      phase: 'finished',
      status: 'success',
      exitCode: 0,
      line: 'all green',
      elapsedMs: 900_000,
    });

    expect(updates.map((update) => update.phase)).toEqual([
      'progress',
      'progress',
      'progress',
      'progress',
      'final',
    ]);
    expect(String(updates[0].text)).toContain('Task started');
    expect(updates.slice(1, 4).map((update) => String(update.text))).toEqual([
      expect.stringContaining('Stage stage 1'),
      expect.stringContaining('Stage stage 2'),
      expect.stringContaining('Stage stage 3'),
    ]);
    // All five went out inside the window, so none of them spent quota.
    for (const update of updates) expect(update.mode).toBe('passive');
  });

  it('queues a result whose send throws, and keeps the chain alive', async () => {
    // A rejected promise in the chain would otherwise wedge every later update for
    // that job. A failed *result* is not lost either: it goes to the queue.
    const updates: string[] = [];
    const queued: Array<{ jobId: string; text: string }> = [];
    const registry = new CronDeliveryRegistry();
    let calls = 0;
    registry.register('qq', {
      async deliver() {},
      async deliverJobUpdate(params) {
        calls += 1;
        if (calls === 2) throw new Error('socket hang up');
        updates.push(params.phase);
      },
    });
    const sink = createJobUpdates(registry, silentLogger, undefined, (result) =>
      queued.push({ jobId: result.jobId, text: result.text }),
    )({
      jobId: 'job_7f3a',
      botId: 'dev',
      sessionId: 'qq:g:123',
      workerId: 'win-main',
      harness: 'codex',
      channel: 'qq',
      chatId: 'g:123',
      triggerMsg: 'om_trigger',
      startedAt: Date.now(),
      title: 'Run the tests',
      rootJobId: 'job_7f3a',
      round: 1,
    })!;

    await sink({ jobId: 'job_7f3a', phase: 'running', line: 'one', elapsedMs: 1_000 });
    await sink({ jobId: 'job_7f3a', phase: 'running', line: 'two', elapsedMs: 2_000 });
    await sink({
      jobId: 'job_7f3a',
      phase: 'finished',
      status: 'success',
      exitCode: 0,
      line: 'done',
      elapsedMs: 3_000,
    });

    // The start line went out, the result's send threw and was queued.
    expect(updates).toEqual(['progress']);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.jobId).toBe('job_7f3a');
    expect(queued[0]!.text).toContain('success');
  });

  it('carries the wall-clock budget into the structured task view', async () => {
    const { sink, updates } = qqSink();
    await sink({
      jobId: 'job_7f3a',
      phase: 'running',
      line: 'one',
      elapsedMs: 1_000,
      budgetMs: 60_000,
    });

    expect((updates[0].task as { budgetMs?: number }).budgetMs).toBe(60_000);
  });

  it('turns the first lifecycle tick into the start line, and keeps ticks for the task view', async () => {
    const { sink: textSink, updates: textUpdates } = qqSink();
    await textSink({
      jobId: 'job_7f3a',
      phase: 'running',
      kind: 'state',
      line: 'Run the tests',
      elapsedMs: 0,
      status: 'queued',
    });
    // The only lifecycle tick a text-only client gets is the first one: it is
    // the start line (§18), and every later tick would spend a window message
    // saying nothing new.
    expect(textUpdates).toHaveLength(1);
    expect(String(textUpdates[0]!.text)).toContain('Task started');

    const delivered: Array<Record<string, unknown>> = [];
    const registry = new CronDeliveryRegistry();
    registry.register('webui', {
      taskView: true,
      async deliver() {},
      async deliverJobUpdate(params) {
        delivered.push(params as unknown as Record<string, unknown>);
      },
    });
    const viewSink = createJobUpdates(
      registry,
      silentLogger,
    )({
      jobId: 'job_7f3a',
      botId: 'dev',
      sessionId: 'webui:p1',
      workerId: 'win-main',
      harness: 'codex',
      channel: 'webui',
      chatId: 'webui:p1',
      triggerMsg: null,
      startedAt: Date.now(),
      title: 'Run the tests',
      rootJobId: 'job_7f3a',
      round: 1,
    })!;
    await viewSink({
      jobId: 'job_7f3a',
      phase: 'running',
      kind: 'state',
      line: 'Run the tests',
      elapsedMs: 0,
      status: 'queued',
    });

    expect(delivered).toHaveLength(1);
    expect((delivered[0].task as { status?: string }).status).toBe('queued');
  });
});

describe('queued results', () => {
  function sinkFor(
    registry: CronDeliveryRegistry,
    channel: string,
    enqueue?: (result: { jobId: string; text: string }) => void,
  ) {
    return createJobUpdates(
      registry,
      silentLogger,
      undefined,
      enqueue,
    )({
      jobId: 'job_q1',
      botId: 'dev',
      sessionId: `${channel}:chat`,
      workerId: 'win-main',
      harness: 'codex',
      channel,
      chatId: 'chat',
      triggerMsg: null,
      startedAt: 1_000,
      title: 'Run the tests',
      rootJobId: 'job_q1',
      round: 1,
    })!;
  }

  it('still sends a result while the channel can answer', async () => {
    // WeChat cannot start a message, but it can answer while the context token
    // lives - so the attempt comes first and the queue is only the fallback.
    const sent: string[] = [];
    const queued: Array<{ jobId: string; text: string }> = [];
    const registry = new CronDeliveryRegistry();
    registry.register('wechat', {
      async deliver() {},
      async deliverNotice(params) {
        sent.push(params.text);
      },
    });

    const sink = sinkFor(registry, 'wechat', (result) => queued.push(result));
    await sink({
      jobId: 'job_q1',
      phase: 'finished',
      status: 'success',
      exitCode: 0,
      line: 'done',
      elapsedMs: 2_000,
    });

    expect(sent).toHaveLength(1);
    expect(queued).toHaveLength(0);
  });

  it('queues a result the channel fails to send', async () => {
    const queued: Array<{ jobId: string; text: string }> = [];
    const registry = new CronDeliveryRegistry();
    registry.register('wechat', {
      async deliver() {},
      // What the real client does when the context token is gone.
      async deliverNotice() {
        throw new Error('no valid context token');
      },
    });

    const sink = sinkFor(registry, 'wechat', (result) => queued.push(result));
    await sink({
      jobId: 'job_q1',
      phase: 'finished',
      status: 'success',
      exitCode: 0,
      line: 'done',
      elapsedMs: 2_000,
    });

    expect(queued).toHaveLength(1);
    expect(queued[0]!.text).toContain('success');
  });

  it('delivers a queued result on the chat next inbound message, then deletes it', async () => {
    const { registry, updates } = deliveryClient();
    const { runtime } = build({ jobDelivery: registry });
    runtime!.resultQueue.enqueue({
      jobId: 'job_q1',
      channel: 'qq',
      chatId: 'g:123',
      text: '■ Result success · 2.0s · exit 0',
    });

    await runtime!.flushQueuedResults({
      channel: 'qq',
      chatId: 'g:123',
      triggerMsgId: 'om_new',
    });

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ phase: 'final', mode: 'passive', triggerMsgId: 'om_new' });
    expect(String(updates[0]!.text)).toContain('resent');
    expect(runtime!.resultQueue.count()).toBe(0);
  });

  it('keeps the row when the late send fails too', async () => {
    const registry = new CronDeliveryRegistry();
    registry.register('qq', {
      async deliver() {},
      async deliverJobUpdate() {
        throw new Error('quota still exhausted');
      },
    });
    const { runtime } = build({ jobDelivery: registry });
    runtime!.resultQueue.enqueue({ jobId: 'job_q1', channel: 'qq', chatId: 'g:123', text: 'done' });

    await runtime!.flushQueuedResults({ channel: 'qq', chatId: 'g:123' });

    const row = runtime!.resultQueue.findByJob('job_q1');
    expect(row?.attempts).toBe(1);
    expect(row?.last_error).toContain('quota still exhausted');
  });
});

describe('createBotRuntime hot reload', () => {
  it('swaps bots, bindings and worker allowlists without a restart', () => {
    const { db, runtime } = build();
    expect(runtime!.router.resolve('telegram', '777')).toBeUndefined();

    runtime!.reload(
      config({
        items: [bot({ id: 'ops', name: 'Ops', channels: [{ channel: 'telegram', chat: '777' }] })],
      }),
    );

    // The new bot routes immediately…
    expect(runtime!.router.resolve('telegram', '777')?.id).toBe('ops');
    // …and the removed one stops routing: its row — and, through the schema's
    // `ON DELETE CASCADE`, the chats bound to it — are gone, so a message in the
    // old chat is a router miss instead of a dispatch under a stale policy.
    expect(runtime!.router.resolve('feishu', 'oc_123')).toBeUndefined();
    expect(new BotRepository(db).findById('dev')).toBeUndefined();
    expect(new BotRepository(db).findBinding('feishu', 'oc_123')).toBeUndefined();
  });

  it('leaves an in-flight job untouched, and keeps its handle', async () => {
    const transport = new FakeTransport({ hang: true });
    const { db, runtime } = build({ transport });

    const running = await runtime!.plane.run({
      botId: 'dev',
      harness: 'codex',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
    });
    expect(running.status).toBe('running');

    // A config save while the job is on the wire: new bot, new limits.
    runtime!.reload(
      config({
        items: [
          bot({
            id: 'dev',
            policy: {
              ...bot().policy,
              max_concurrency: 1,
              max_wall_clock_ms: 5_000,
              first_output_timeout_ms: 120_000,
              abort_on_auth_failure: true,
            },
          }),
        ],
      }),
    );

    // The job keeps its plan: still live, still `running` in the ledger (not
    // swept to `orphaned`), and still reachable through the same plane handle.
    expect(runtime!.plane.getStatus('dev', running.jobId)?.live).toBe(true);
    expect(new WorkerJobRepository(db).findById(running.jobId)?.status).toBe('running');
    const settled = await runtime!.plane.cancel('dev', running.jobId);
    expect(settled.cancelled).toBe(true);
    expect(new WorkerJobRepository(db).findById(running.jobId)?.status).toBe('cancelled');
  });

  it('keeps the previous registry when the new config cannot be materialised', () => {
    const { runtime } = build();

    runtime!.reload(config({ items: [bot({ id: 'dev', agent: 'ghost-agent' })] }));

    // A bot pointing at a deleted agent is a boot-time error; on reload it must
    // not take the working routing table down with it.
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
  });

  it('writes nothing at all when the new config is invalid', () => {
    // §17.4's promise is all-or-nothing: a half-materialised registry would leave
    // the table advertising bots (and workers) the plane's previous config cannot
    // admit. The broken entry is last, so a write-as-you-validate loop would have
    // already applied `ops` and the new worker port by the time it threw.
    const { db, runtime } = build();
    const broken = config({
      items: [
        bot({ id: 'ops', name: 'Ops', channels: [{ channel: 'telegram', chat: '777' }] }),
        bot({ id: 'dev', agent: 'ghost-agent' }),
      ],
    });
    broken.workers = [{ ...worker, port: 9999 }];

    runtime!.reload(broken);

    // Routing is the previous one…
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
    expect(runtime!.router.resolve('telegram', '777')).toBeUndefined();
    // …and neither the bot before the failing entry nor the worker was written.
    expect(new BotRepository(db).findById('ops')).toBeUndefined();
    const workers = db.prepare('SELECT * FROM workers').all() as Array<Record<string, unknown>>;
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({ id: 'win-main', port: 8022 });
  });
});

describe('account-scoped bindings in the bot runtime', () => {
  it('syncs and routes account-scoped config bindings without leaking across accounts', () => {
    const { runtime } = build({
      config: config({
        items: [bot({ channels: [{ channel: 'telegram:sales', chat: '123' }] })],
      }),
    });

    expect(runtime!.router.resolve('telegram:sales', '123')?.id).toBe('dev');
    expect(runtime!.router.resolve('telegram:support', '123')).toBeUndefined();
    expect(runtime!.router.resolve('telegram', '123')).toBeUndefined();
  });

  it('lets a base-channel config binding cover every account of that channel', () => {
    const { runtime } = build({
      config: config({
        items: [bot({ channels: [{ channel: 'telegram', chat: '123' }] })],
      }),
    });

    expect(runtime!.router.resolve('telegram', '123')?.id).toBe('dev');
    expect(runtime!.router.resolve('telegram:sales', '123')?.id).toBe('dev');
    expect(runtime!.router.resolve('telegram:sales', '999')).toBeUndefined();
  });
});
