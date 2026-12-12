/**
 * The worker health probe (§7.5, §13 step 0) and the `worker_health` tool.
 *
 * The probe is the only part of the layer that answers "why can this worker not
 * run my job" without dispatching one, so these tests pin the three things a
 * wrong implementation would get silently wrong:
 *
 *  - **one ssh command per worker**, carrying `node -v` plus one `--version` per
 *    configured harness and a marker per check — not one connection per question
 *    (N `ConnectTimeout`s against a host that is off);
 *  - **a verdict, never an exception**: timeout, spawn error and a garbled answer
 *    all end as `status`, because this is awaited from a chat turn (§17.2);
 *  - **the row is written**: `workers.status` / `last_seen_at` is what `/bot
 *    health` and the WebUI read next time, and `unreachable` must keep the last
 *    successful sighting (§7.5).
 */

import { describe, expect, it, afterEach } from 'vitest';
import pino from 'pino';
import type Database from 'better-sqlite3';
import type {
  AppConfig,
  AppServices,
  BotConfig,
  BotPolicyConfig,
  WorkerConfig,
} from '../../src/app/types';
import { openDatabase } from '../../src/memory/db';
import { WorkerRepository } from '../../src/memory/repositories/worker-repository';
import { buildProbeCommand, parseProbeOutput, WorkerHealthProbe } from '../../src/bots/health';
import type {
  WorkerTransport,
  WorkerTransportRequest,
  WorkerTransportResult,
  WorkerTransportRun,
} from '../../src/bots/ssh-transport';
import {
  getCapabilityForTool,
  approvalRiskForTool,
} from '../../src/policy/tool-capability-registry';
import { BOT_LAYER_TOOLS } from '../../src/policy/tool-visibility';
import { createToolContext } from '../../src/tools/platform/tool-context';
import type { ToolDefinition } from '../../src/tools/platform/tool-definition';
import {
  createWorkerHealthToolDefinition,
  workerHealthCapability,
} from '../../src/tools/builtins/worker/health-definition';
import { createBotRuntime } from '../../src/app/composers/bot-runtime';
import { handleCommand, type CommandDeps } from '../../src/commands/command-handler';
import { i18n } from '../../src/i18n/index';
import { FakeTransport } from './fake-transport';

const silentLogger = pino({ level: 'silent' });

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function policy(): BotPolicyConfig {
  return {
    require_approval: [],
    deny_tools: [],
    undo_window_ms: 30_000,
    confirm_irreversible: [],
    max_concurrency: 2,
    max_jobs_per_hour: 10,
    max_wall_clock_ms: 60_000,
    first_output_timeout_ms: 120_000,
    final_grace_ms: 5_000,
    abort_on_auth_failure: true,
    wake_on_completion: true,
    allow_elevated: false,
    max_output_bytes: 65_536,
    allow_chat_commands: [],
  };
}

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
  harnesses: ['codex', 'dsh'],
  workspace_roots: ['E:/Code'],
};

/** A second worker the bot may not use — the probe's scoping seam. */
const SPARE: WorkerConfig = { ...WORKER, id: 'win-spare', host: '192.168.1.204' };

const BOT: BotConfig = {
  id: 'dev',
  name: '小D',
  agent: 'coder',
  persona_append: '',
  channels: [],
  memory_scope: 'bot:dev',
  workers: ['win-main'],
  policy: policy(),
};

const CONFIG = {
  database: { path: ':memory:' },
  workers: [WORKER, SPARE],
  bots: { enabled: true, items: [BOT] },
} as unknown as AppConfig;

/** Both harnesses present, each announcing itself before its marker. */
const HEALTHY_LINES = [
  'v22.4.0',
  'OMA-HEALTH-ok-node',
  'codex-cli 0.160.0',
  'OMA-HEALTH-ok-codex',
  // A missing harness: the far side prints its "not recognized" error to stderr
  // and only the marker to stdout.
  'OMA-HEALTH-missing-dsh',
];

interface Harness {
  db: Database.Database;
  workers: WorkerRepository;
  transport: FakeTransport;
  probe: WorkerHealthProbe;
}

function setup(
  script: ConstructorParameters<typeof FakeTransport>[0] = { lines: HEALTHY_LINES },
): Harness {
  const db = openDatabase(':memory:');
  const workers = new WorkerRepository(db);
  for (const worker of CONFIG.workers ?? []) {
    workers.upsert({
      id: worker.id,
      host: worker.host,
      port: worker.port,
      sshUser: worker.user,
      keyRef: worker.key_path,
      os: worker.os,
      harnesses: worker.harnesses,
    });
  }
  const transport = new FakeTransport(script);
  const probe = new WorkerHealthProbe({
    config: CONFIG,
    logger: silentLogger,
    workerRepository: workers,
    transport,
  });
  cleanups.push(() => {
    db.close();
  });
  return { db, workers, transport, probe };
}

describe('the probe command (§13 step 0 in one round trip)', () => {
  it('asks node and every configured harness, with a marker each', () => {
    const command = buildProbeCommand(WORKER);

    expect(command).toBe(
      'node -v && echo OMA-HEALTH-ok-node || echo OMA-HEALTH-missing-node' +
        ' && codex --version && echo OMA-HEALTH-ok-codex || echo OMA-HEALTH-missing-codex' +
        ' && dsh --version && echo OMA-HEALTH-ok-dsh || echo OMA-HEALTH-missing-dsh',
    );
  });

  it('names no runner for agent harnesses: a health check runs no agent', () => {
    expect(buildProbeCommand(WORKER)).not.toContain('runner.js');
    expect(buildProbeCommand(WORKER)).not.toContain('--prompt-file');
  });

  it('checks exec through the runner instead of `exec --version`', () => {
    // `exec` is not a CLI: on POSIX it is a shell builtin and on Windows it does
    // not exist, so `exec --version` was red on every worker. The runner's own
    // --check tests what an exec job needs.
    const worker: WorkerConfig = {
      ...WORKER,
      harnesses: ['exec'],
      elevated_root: 'E:/Tools/oma-elevated',
    };
    const command = buildProbeCommand(worker);

    expect(command).toContain(
      'node E:/Tools/oma-runner/runner.js --check --exec-shell powershell --elevated E:/Tools/oma-elevated',
    );
    expect(command).toContain('echo OMA-HEALTH-ok-exec');
    expect(command).not.toContain('exec --version');
  });

  it('quotes a runner path with a space and carries the configured interpreter', () => {
    const worker: WorkerConfig = {
      ...WORKER,
      harnesses: ['exec'],
      runner: 'E:/Tools/oma runner/runner.js',
      exec_shell: 'bash',
      os: 'linux',
    };
    const command = buildProbeCommand(worker);

    expect(command).toContain("'E:/Tools/oma runner/runner.js' --check --exec-shell bash");
    expect(command).not.toContain('--elevated');
  });

  it('parses presence, absence and the version line that precedes a marker', () => {
    const parsed = parseProbeOutput(WORKER, HEALTHY_LINES);

    expect(parsed.nodePresent).toBe(true);
    expect(parsed.nodeVersion).toBe('v22.4.0');
    expect(parsed.harnesses).toEqual([
      { harness: 'codex', present: true, version: 'codex-cli 0.160.0' },
      { harness: 'dsh', present: false, version: null },
    ]);
    expect(parsed.answered).toBe(true);
  });

  it('reports nothing answered when the far side printed no marker', () => {
    const parsed = parseProbeOutput(WORKER, ['bash: node: command not found']);

    expect(parsed.answered).toBe(false);
    expect(parsed.nodePresent).toBe(false);
    expect(parsed.harnesses.every((harness) => !harness.present)).toBe(true);
  });
});

describe('WorkerHealthProbe', () => {
  it('probes every allowed worker with one ssh command each and records ok', async () => {
    const harness = setup();

    const results = await harness.probe.probeAll(BOT.id);

    // The bot lists `win-main` only: `win-spare` is configured but not probed, so
    // the health command cannot reach a host the bot may not dispatch to (§9.1).
    expect(results.map((result) => result.workerId)).toEqual(['win-main']);
    expect(harness.transport.requests).toHaveLength(1);
    expect(harness.transport.requests[0].command).toContain('codex --version');
    expect(harness.transport.requests[0].prompt).toBe('');

    const [result] = results;
    expect(result.status).toBe('ok');
    expect(result.nodePresent).toBe(true);
    expect(result.nodeVersion).toBe('v22.4.0');
    expect(result.harnesses.map((entry) => entry.present)).toEqual([true, false]);
    expect(result.error).toBeUndefined();

    const row = harness.workers.findById('win-main');
    expect(row?.status).toBe('ok');
    // Epoch ms, not a formatted string — every timestamp in this repo (§12).
    expect(typeof row?.last_seen_at).toBe('number');
    expect(row!.last_seen_at).toBe(result.checkedAt);
  });

  it('keeps the last successful sighting when the host stops answering', async () => {
    const harness = setup();
    await harness.probe.probe('win-main');
    const seenAt = harness.workers.findById('win-main')!.last_seen_at;

    // Now the far side answers nothing at all: no markers, only ssh's own error.
    const dead = setup({ lines: [], stderr: ['ssh: connect to host refused'], exitCode: 255 });
    dead.workers.updateHealth('win-main', 'ok', seenAt!);

    const result = await dead.probe.probe('win-main');

    expect(result.status).toBe('unreachable');
    expect(result.error).toContain('ssh: connect to host refused');
    const row = dead.workers.findById('win-main');
    expect(row?.status).toBe('unreachable');
    // "Last worked at" is what tells the operator how long the host has been gone.
    expect(row?.last_seen_at).toBe(seenAt);
  });

  it('reports a spawn failure as status, not as a throw', async () => {
    const harness = setup();
    const failing: WorkerTransport = {
      run: (): WorkerTransportRun => ({
        pid: undefined,
        done: Promise.resolve<WorkerTransportResult>({
          exitCode: null,
          stderr: '',
          cancelled: false,
          error: 'spawn ssh ENOENT',
        }),
        terminate: () => undefined,
      }),
    };
    const probe = new WorkerHealthProbe({
      config: CONFIG,
      logger: silentLogger,
      workerRepository: harness.workers,
      transport: failing,
    });

    const result = await probe.probe('win-main');
    expect(result.status).toBe('unreachable');
    expect(result.error).toBe('spawn ssh ENOENT');
    expect(harness.workers.findById('win-main')?.status).toBe('unreachable');
  });

  it('times out inside its budget and signals the channel', async () => {
    const harness = setup({ hang: true });
    const probe = new WorkerHealthProbe({
      config: CONFIG,
      logger: silentLogger,
      workerRepository: harness.workers,
      transport: harness.transport,
      timeoutMs: 40,
      killGraceMs: 10,
    });

    const result = await probe.probe('win-main');

    expect(result.timedOut).toBe(true);
    expect(result.status).toBe('unreachable');
    expect(result.error).toContain('timed out');
    expect(harness.transport.terminated[0]).toBe(true);
  });

  it('gives up on a channel that never closes, instead of hanging the caller', async () => {
    const harness = setup();
    const wedged: WorkerTransport = {
      // Neither terminate() nor the close ever happens — the worst case a turn
      // must survive. Only the hard deadline can end this probe.
      run: (_request: WorkerTransportRequest): WorkerTransportRun => ({
        pid: undefined,
        done: new Promise<WorkerTransportResult>(() => undefined),
        terminate: () => undefined,
      }),
    };
    const probe = new WorkerHealthProbe({
      config: CONFIG,
      logger: silentLogger,
      workerRepository: harness.workers,
      transport: wedged,
      timeoutMs: 40,
      killGraceMs: 10,
    });

    const result = await probe.probe('win-main');
    expect(result.timedOut).toBe(true);
    expect(result.status).toBe('unreachable');
  });

  it('refuses a worker the bot may not use, without opening a connection', async () => {
    const harness = setup();

    const forbidden = await harness.probe.probe('win-spare', BOT.id);
    expect(forbidden.status).toBe('unknown');
    expect(forbidden.error).toContain('may not dispatch');
    expect(harness.transport.requests).toHaveLength(0);

    const unknown = await harness.probe.probe('ghost');
    expect(unknown.status).toBe('unknown');
    expect(unknown.error).toContain('not in workers');
    expect(harness.transport.requests).toHaveLength(0);
  });
});

describe('worker_health tool', () => {
  function toolOf(harness: Harness, botId = BOT.id): ToolDefinition {
    return createWorkerHealthToolDefinition({ health: harness.probe, botId });
  }

  it('declares the read-only capability the approval gate resolves', () => {
    expect(workerHealthCapability).toEqual(getCapabilityForTool('worker_health'));
    expect(getCapabilityForTool('worker_health').readOnly).toBe(true);
    expect(getCapabilityForTool('worker_health').approvalDefault).toBe('none');
    // Read-only tool, low risk: no card, and the profile exemption covers it.
    expect(approvalRiskForTool('worker_health', undefined)).toBe('low');
    expect(BOT_LAYER_TOOLS.has('worker_health')).toBe(true);
  });

  it('renders node and one row per harness', async () => {
    const harness = setup();
    const result = await toolOf(harness).execute({}, ctx());

    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('win-main — ok');
    expect(text).toContain('v22.4.0');
    expect(text).toContain('codex-cli 0.160.0');
    expect(text).toContain('dsh');
    expect(text).toContain('✗ missing');
    expect(result.metadata).toMatchObject({
      workers: [{ workerId: 'win-main', status: 'ok', nodeVersion: 'v22.4.0' }],
    });
  });

  it('answers a forbidden id as an error so the model fixes the id', async () => {
    const harness = setup();
    const result = await toolOf(harness).execute({ worker_id: 'win-spare' }, ctx());

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('may not dispatch');
    expect(harness.transport.requests).toHaveLength(0);
  });
});

function ctx(): ReturnType<typeof createToolContext> {
  return createToolContext({} as AppServices, {
    sessionId: 'feishu:oc_test',
    channel: 'feishu',
    chatId: 'oc_test',
  });
}

/**
 * §17.1: the health check is part of the layer, so it must not exist without it.
 *
 * `tests/bots/inert-mode.test.ts` proves the same thing at the agent turn (the
 * plain tool list has no `worker_health`); this is the seam itself — no runtime,
 * no probe, no statement against `workers`, and `/bot health` still answers.
 */
describe('inert while `bots:` is absent', () => {
  const off = { database: { path: ':memory:' } } as unknown as AppConfig;

  it('builds no runtime, so there is no probe to construct', () => {
    let prepared = 0;
    const db = {
      prepare: () => {
        prepared += 1;
        throw new Error('the bot layer must not prepare a statement while disabled');
      },
    } as unknown as Database.Database;

    const runtime = createBotRuntime({
      config: off,
      db,
      logger: silentLogger,
      resolveAgent: () => ({ id: 'coder' }),
      policyCenter: undefined,
      getServices: () => undefined,
    });

    expect(runtime).toBeUndefined();
    expect(prepared).toBe(0);
  });

  it('answers /bot health with the off message instead of forwarding to the model', async () => {
    const result = await handleCommand('/bot health', 'feishu:oc_1', {
      agentService: {} as CommandDeps['agentService'],
    });

    expect(result?.reply).toBe(i18n.t('bots:off'));
    expect(result?.forwardText).toBeUndefined();
  });
});
