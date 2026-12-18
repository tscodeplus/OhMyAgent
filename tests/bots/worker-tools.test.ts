/**
 * The four `worker_*` tools (MyDocs/BOT_FEATURE_PLAN.md §5.3, §15).
 *
 * Two contracts are load-bearing here and neither is about formatting:
 *
 *  - **no approval**: every worker tool resolves to `approvalDefault: 'none'` in
 *    the *static* capability table (`getCapabilityForTool`, which the approval
 *    gate reads). The static table wins over runtime registration, so a missing
 *    entry would silently fall into the fail-closed `mutating` default and put a
 *    card in front of every dispatch — exactly what §15 rules out;
 *  - **no synchronous long job**: `wait: true` is refused unless a `timeout_ms`
 *    at or below the 60 s ceiling is given, because the synchronous form would
 *    otherwise wedge the turn (§5.3).
 */

import { describe, expect, it, afterEach } from 'vitest';
import pino from 'pino';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type {
  AppConfig,
  AppServices,
  BotConfig,
  BotPolicyConfig,
  WorkerConfig,
} from '../../src/app/types';
import { openDatabase } from '../../src/memory/db';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';
import { WorkerRepository } from '../../src/memory/repositories/worker-repository';
import { WorkerPlane } from '../../src/bots/worker-plane';
import { WorkerHealthProbe } from '../../src/bots/health';
import { RequesterIdentityStore } from '../../src/bots/requester-identity';
import {
  getCapabilityForTool,
  approvalRiskForTool,
} from '../../src/policy/tool-capability-registry';
import { createToolContext } from '../../src/tools/platform/tool-context';
import type { ToolDefinition } from '../../src/tools/platform/tool-definition';
import {
  createWorkerRunToolDefinition,
  workerRunCapability,
} from '../../src/tools/builtins/worker/run-definition';
import {
  createWorkerStatusToolDefinition,
  workerStatusCapability,
} from '../../src/tools/builtins/worker/status-definition';
import {
  createWorkerOutputToolDefinition,
  workerOutputCapability,
} from '../../src/tools/builtins/worker/output-definition';
import {
  createWorkerCancelToolDefinition,
  workerCancelCapability,
} from '../../src/tools/builtins/worker/cancel-definition';
import {
  createWorkerExecToolDefinition,
  workerExecCapability,
} from '../../src/tools/builtins/worker/exec-definition';
import { FakeTransport } from './fake-transport';

const silentLogger = pino({ level: 'silent' });
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function policy(overrides: Partial<BotPolicyConfig> = {}): BotPolicyConfig {
  return {
    deny_tools: [],
    max_concurrency: 2,
    max_jobs_per_hour: 10,
    max_wall_clock_ms: 1_800_000,
    first_output_timeout_ms: 120_000,
    abort_on_auth_failure: true,
    wake_on_completion: true,
    final_grace_ms: 5_000,
    allow_elevated: false,
    max_output_bytes: 8_388_608,
    ...overrides,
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
  harnesses: ['codex', 'claude', 'pi', 'dsh', 'exec'],
  workspace_roots: ['E:/Code'],
};

const BOT: BotConfig = {
  id: 'dev',
  name: '小D',
  agent: 'coder',
  persona_append: '',
  channels: [{ channel: 'feishu', chat: 'oc_test' }],
  memory_scope: 'bot:dev',
  workers: ['win-main'],
  policy: policy(),
};

const CONFIG = {
  database: { path: path.join(tmpdir(), 'oma-worker-tools', 'app.db') },
  workers: [WORKER],
  bots: { enabled: true, items: [BOT] },
} as unknown as AppConfig;

const CODEX_LINES = [
  '{"id":"0","msg":{"type":"session_configured","session_id":"019a-codex"}}',
  '{"id":"1","msg":{"type":"agent_message","message":"fixed the type error"}}',
];

interface Harness {
  plane: WorkerPlane;
  repo: WorkerJobRepository;
  health: WorkerHealthProbe;
  requester: RequesterIdentityStore;
  transport: FakeTransport;
  tools: {
    run: ToolDefinition;
    exec: ToolDefinition;
    status: ToolDefinition;
    output: ToolDefinition;
    cancel: ToolDefinition;
  };
}

function setup(script: ConstructorParameters<typeof FakeTransport>[0] = {}, graceMs = 20): Harness {
  const db: Database.Database = openDatabase(':memory:');
  const repo = new WorkerJobRepository(db);
  const spillDir = mkdtempSync(path.join(tmpdir(), 'oma-worker-tools-spill-'));
  const transport = new FakeTransport(script);
  const plane = new WorkerPlane({
    config: CONFIG,
    logger: silentLogger,
    workerJobRepository: repo,
    transport,
    spillDir,
  });
  const health = new WorkerHealthProbe({
    config: CONFIG,
    logger: silentLogger,
    workerRepository: new WorkerRepository(db),
    transport,
  });
  cleanups.push(async () => {
    await plane.shutdown();
    db.close();
    rmSync(spillDir, { recursive: true, force: true });
  });
  const requester = new RequesterIdentityStore();
  // A dispatch waits for a short job (§16.3); the suite shortens that to a tick so
  // a hanging job is still returned as `running` immediately.
  const deps = { plane, health, requester, botId: BOT.id, graceMs };
  return {
    plane,
    repo,
    health,
    requester,
    transport,
    tools: {
      run: createWorkerRunToolDefinition(deps),
      exec: createWorkerExecToolDefinition(deps),
      status: createWorkerStatusToolDefinition(deps),
      output: createWorkerOutputToolDefinition(deps),
      cancel: createWorkerCancelToolDefinition(deps),
    },
  };
}

function ctx(
  over: Partial<Parameters<typeof createToolContext>[1]> = {},
): ReturnType<typeof createToolContext> {
  return createToolContext({} as AppServices, {
    sessionId: 'feishu:oc_test',
    channel: 'feishu',
    chatId: 'oc_test',
    ...over,
  });
}

type RunArgs = {
  harness: 'codex' | 'claude' | 'pi' | 'dsh';
  title: string;
  prompt: string;
  cwd: string;
  worker?: string;
  session_ref?: string;
  timeout_ms?: number;
  wait?: boolean;
};

function runArgs(overrides: Partial<RunArgs> = {}): RunArgs {
  return {
    harness: 'codex',
    title: 'Run the tests',
    prompt: 'run the tests',
    cwd: 'E:/Code/shop',
    ...overrides,
  };
}

describe('worker tool surface', () => {
  const { tools } = setup();

  it('exposes the tools under the names the design uses', () => {
    expect(tools.run.name).toBe('worker_run');
    expect(tools.exec.name).toBe('worker_exec');
    expect(tools.status.name).toBe('worker_status');
    expect(tools.output.name).toBe('worker_output');
    expect(tools.cancel.name).toBe('worker_cancel');
    for (const tool of Object.values(tools)) expect(tool.category).toBe('task');
  });

  it('declares exactly the capability the approval gate resolves', () => {
    // The gate reads `getCapabilityForTool`, not the definition, so a drift
    // between the two is an approval decision nobody would notice.
    expect(tools.run.capability).toEqual(getCapabilityForTool('worker_run'));
    expect(tools.exec.capability).toEqual(getCapabilityForTool('worker_exec'));
    expect(workerExecCapability).toEqual(getCapabilityForTool('worker_exec'));
    expect(tools.status.capability).toEqual(getCapabilityForTool('worker_status'));
    expect(tools.output.capability).toEqual(getCapabilityForTool('worker_output'));
    expect(tools.cancel.capability).toEqual(getCapabilityForTool('worker_cancel'));
    expect(workerRunCapability).toEqual(getCapabilityForTool('worker_run'));
    expect(workerStatusCapability).toEqual(getCapabilityForTool('worker_status'));
    expect(workerOutputCapability).toEqual(getCapabilityForTool('worker_output'));
    expect(workerCancelCapability).toEqual(getCapabilityForTool('worker_cancel'));
  });

  it('never asks for approval — the bot path is 0-click by design (§15)', () => {
    for (const name of [
      'worker_run',
      'worker_exec',
      'worker_status',
      'worker_output',
      'worker_cancel',
    ]) {
      expect(getCapabilityForTool(name).approvalDefault).toBe('none');
    }
    // …but the risk labels still separate dispatch/kill from the read paths.
    expect(approvalRiskForTool('worker_status', undefined)).toBe('low');
    expect(approvalRiskForTool('worker_output', undefined)).toBe('low');
    expect(approvalRiskForTool('worker_run', undefined)).toBe('medium');
    expect(approvalRiskForTool('worker_exec', undefined)).toBe('medium');
    expect(approvalRiskForTool('worker_cancel', undefined)).toBe('medium');
  });
});

describe('worker_run', () => {
  it("returns a short job's result instead of making the model poll for it", async () => {
    // The common harness job takes 20–60 s; a dispatch waits that long (§16.3)
    // because the model otherwise polls, and one run re-dispatched the same job
    // 26 s in because nothing had answered it.
    const { tools, plane } = setup({ lines: CODEX_LINES, resolveAfterMs: 5 });

    const result = await tools.run.execute(runArgs(), ctx());
    const text = (result.content[0] as { text: string }).text;

    expect(result.isError).toBeFalsy();
    expect(text).toContain('finished: success, exit 0');
    // The tail is in hand, so the next move is an answer, not another call.
    expect(text).toContain('fixed the type error');
    expect(text).not.toContain('worker_status');
    // …and the completion wake knows not to say it again.
    const jobId = String((result.metadata as { jobId: string }).jobId);
    expect(plane.wasAnswered(jobId)).toBe(true);
  });

  it('drops the claim when the job outlives the grace, so the wake still fires', async () => {
    // The claim is set before the wait and cleared when the wait times out: a long
    // job must not be left "answered", or its completion push would be suppressed
    // and the conversation would never hear the result.
    const { tools, plane } = setup({ lines: CODEX_LINES, hang: true });
    const result = await tools.run.execute(runArgs(), ctx());
    const jobId = String((result.metadata as { jobId: string }).jobId);

    expect(plane.wasAnswered(jobId)).toBe(false);
    await tools.cancel.execute({ job_id: jobId }, ctx());
  });

  it('returns a long job immediately, and says it will report back', async () => {
    const { tools, repo } = setup({ lines: CODEX_LINES, hang: true });
    const result = await tools.run.execute(runArgs(), ctx());

    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('job job_');
    expect(text).toContain('Still running');
    expect(text).toContain('woken with the result when it settles');
    expect(result.metadata).toMatchObject({ status: 'running', workerId: 'win-main' });

    const jobId = String((result.metadata as { jobId: string }).jobId);
    expect(repo.findById(jobId)?.requested_by).toBe('feishu:oc_test');
    await tools.cancel.execute({ job_id: jobId }, ctx());
  });

  it('still reports the job id when the model asks for the async shape', async () => {
    const { tools } = setup({ lines: CODEX_LINES });
    const result = await tools.run.execute(runArgs({ wait: true, timeout_ms: 5_000 }), ctx());

    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('job job_');
    expect(text).toContain('finished: success');
  });

  it('records the platform sender as requested_by, and falls back to the session', async () => {
    const harness = setup({ lines: CODEX_LINES });

    // What the agent factory writes when the bot turn is assembled (§9.4).
    harness.requester.remember('feishu:oc_test', 'ou_operator');
    const identified = await harness.tools.run.execute(runArgs(), ctx());
    const identifiedId = String((identified.metadata as { jobId: string }).jobId);
    expect(harness.repo.findById(identifiedId)?.requested_by).toBe('ou_operator');

    // A session the factory never saw (older build, unresolvable chat): the
    // session key is still something an operator can grep for.
    const anonymous = await harness.tools.run.execute(runArgs(), {
      ...ctx(),
      sessionId: 'feishu:oc_unknown',
    });
    const anonymousId = String((anonymous.metadata as { jobId: string }).jobId);
    expect(harness.repo.findById(anonymousId)?.requested_by).toBe('feishu:oc_unknown');
  });

  it('records the triggering message id as trigger_msg (§8 passive window)', async () => {
    const harness = setup({ lines: CODEX_LINES });
    const result = await harness.tools.run.execute(runArgs(), {
      ...ctx(),
      messageId: 'om_trigger',
    });
    const jobId = String((result.metadata as { jobId: string }).jobId);
    expect(harness.repo.findById(jobId)?.trigger_msg).toBe('om_trigger');

    const withoutMessage = await harness.tools.run.execute(runArgs(), ctx());
    const otherId = String((withoutMessage.metadata as { jobId: string }).jobId);
    expect(harness.repo.findById(otherId)?.trigger_msg).toBeNull();
  });

  it('refuses wait: true without a short timeout', async () => {
    const { tools, transport } = setup({ lines: CODEX_LINES });

    const noTimeout = await tools.run.execute(runArgs({ wait: true }), ctx());
    expect(noTimeout.isError).toBe(true);
    expect((noTimeout.content[0] as { text: string }).text).toContain('timeout_ms <= 60000');

    const tooLong = await tools.run.execute(runArgs({ wait: true, timeout_ms: 600_000 }), ctx());
    expect(tooLong.isError).toBe(true);

    // Neither was dispatched.
    expect(transport.requests).toHaveLength(0);
  });

  it('runs synchronously at exactly the ceiling and returns the summary', async () => {
    const { tools } = setup({ lines: CODEX_LINES });
    const result = await tools.run.execute(runArgs({ wait: true, timeout_ms: 60_000 }), ctx());

    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('succeeded');
    expect(text).toContain('fixed the type error');
  });

  it('reports a refusal as an error the model can act on', async () => {
    const { tools, transport } = setup();
    const result = await tools.run.execute(runArgs({ cwd: 'C:/Windows' }), ctx());

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('cwd_outside_workspace_roots');
    expect(text).toContain('rejected');
    expect(transport.requests).toHaveLength(0);
    expect(result.metadata).toMatchObject({ status: 'rejected' });
  });

  it('passes a session_ref through so a follow-up job resumes', async () => {
    const { tools, transport } = setup({ lines: CODEX_LINES });
    await tools.run.execute(runArgs({ session_ref: '019a-codex' }), ctx());
    expect(transport.requests[0].command).toContain('--resume 019a-codex');
  });

  it('announces before the first progress line', async () => {
    const { tools } = setup({ lines: CODEX_LINES, resolveAfterMs: 50 });
    const seen: string[] = [];
    await tools.run.execute(
      runArgs(),
      ctx({
        onProgress: (text) => seen.push(`progress:${text}`),
        onTaskAnchor: (task) => seen.push(`anchor:${task.jobId}`),
      }),
    );
    expect(seen[0]).toMatch(/^anchor:/);
  });

  it('tells the model a cancelled job was the user stopping it', async () => {
    // A long grace so the cancel lands while the dispatch is still waiting -
    // exactly what the stop button does.
    const { tools, plane, repo } = setup({ lines: CODEX_LINES, hang: true }, 5_000);
    const pending = tools.run.execute(runArgs(), ctx());
    let jobId = '';
    const started = Date.now();
    while (!jobId && Date.now() - started < 2_000) {
      jobId = repo.listLive()[0]?.id ?? '';
      if (!jobId) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(jobId).not.toBe('');
    await plane.cancel(BOT.id, jobId);

    const result = await pending;
    const text = (result.content[0] as { text: string }).text;
    // Whose decision it was, so the model does not read it as a failure to fix.
    expect(text).toContain('The user cancelled this job');
    expect(text).toContain('Do not dispatch the same work again');
  });

  it('announces the job even when the call waits for it', async () => {
    // `wait: true` holds run() until the job is over - the card must not wait too.
    const { tools, repo } = setup({ lines: CODEX_LINES, resolveAfterMs: 50 });
    let anchoredJobId = '';
    let endedAtAtAnchor: number | null | undefined;
    const result = await tools.run.execute(
      runArgs({ wait: true, timeout_ms: 5_000 }),
      ctx({
        onTaskAnchor: (task) => {
          anchoredJobId = task.jobId;
          endedAtAtAnchor = repo.findById(task.jobId)?.ended_at;
        },
      }),
    );

    expect(anchoredJobId).toBe(String((result.metadata as { jobId: string }).jobId));
    // It fired before the job it names had finished.
    expect(endedAtAtAnchor ?? undefined).toBeUndefined();
  });

  it('announces the job before waiting for it, so the card opens with the call', async () => {
    // The wait can last the whole grace period; the anchor must not.
    const { tools, plane } = setup({ lines: CODEX_LINES, hang: true });
    const anchors: Array<{ jobId: string; title?: string }> = [];
    const result = await tools.run.execute(
      runArgs(),
      ctx({ onTaskAnchor: (task) => anchors.push(task) }),
    );
    const jobId = String((result.metadata as { jobId: string }).jobId);

    expect(anchors).toEqual([{ jobId, title: 'Run the tests' }]);
    await tools.cancel.execute({ job_id: jobId }, ctx());
  });

  it('anchors the task in the tool metadata, leaving the text alone', async () => {
    // The transcript renders the task card at the dispatch point from `details`
    // (never sent to the model); the model-facing sentence is unchanged.
    const { tools, repo } = setup({ lines: CODEX_LINES, resolveAfterMs: 5 });
    const result = await tools.run.execute(runArgs(), ctx());
    const jobId = String((result.metadata as { jobId: string }).jobId);

    expect((result.metadata as { workerTask?: unknown }).workerTask).toEqual({
      jobId,
      title: 'Run the tests',
    });
    expect((result.metadata as { workerTask?: { title?: string } }).workerTask?.title).toBe(
      repo.findById(jobId)?.title,
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain(`job ${jobId}`);
    expect(text).not.toContain('workerTask');
  });
});

describe('worker_status / worker_output / worker_cancel', () => {
  async function dispatchOne(harness: Harness): Promise<string> {
    const result = await harness.tools.run.execute(runArgs(), ctx());
    const jobId = String((result.metadata as { jobId: string }).jobId);
    // Let the background job finish so the assertions read a settled row.
    const started = Date.now();
    while (harness.repo.findById(jobId)?.ended_at == null) {
      if (Date.now() - started > 3_000) throw new Error('job did not finish');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return jobId;
  }

  it('reports state, exit code and the last lines', async () => {
    const harness = setup({ lines: CODEX_LINES });
    const jobId = await dispatchOne(harness);

    const result = await harness.tools.status.execute({ job_id: jobId }, ctx());
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('status:   success');
    expect(text).toContain('exit:     0');
    expect(text).toContain('session:  019a-codex');
    expect(text).toContain('fixed the type error');
  });

  it('says a running job is working, and how long it has been quiet', async () => {
    // The row holds no tail until the job settles, so a status read during the
    // run is the model's only evidence that the job is alive (§16.3). The fake
    // transport stays open after its lines, which is the window being tested.
    const harness = setup({
      lines: [
        '{"type":"item.started","item":{"type":"command_execution","command":"Get-ChildItem"}}',
      ],
      resolveAfterMs: 5_000,
    });
    const started = await harness.tools.run.execute(runArgs(), ctx());
    const jobId = String((started.metadata as { jobId: string }).jobId);

    const deadline = Date.now() + 3_000;
    let text = '';
    do {
      const live = await harness.tools.status.execute({ job_id: jobId }, ctx());
      text = (live.content[0] as { text: string }).text;
      if (text.includes('output:   ')) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    } while (Date.now() < deadline);

    expect(text).toMatch(/output:\s+\d+ chars/);
    expect(text).toContain('silence:');
    // The poll that a model makes anyway learns it does not need to keep going.
    expect(text).toContain('woken with the result when the job settles');
    // The command it is running, not an empty tail.
    expect(text).toContain('Get-ChildItem');
    await harness.tools.cancel.execute({ job_id: jobId }, ctx());
  });

  it('refuses a job that belongs to another bot or does not exist', async () => {
    const harness = setup({ lines: CODEX_LINES });
    const missing = await harness.tools.status.execute({ job_id: 'job_nope' }, ctx());
    expect(missing.isError).toBe(true);
    expect((missing.content[0] as { text: string }).text).toContain('No worker job');

    const otherBot = createWorkerStatusToolDefinition({
      plane: harness.plane,
      health: harness.health,
      requester: harness.requester,
      botId: 'other',
    });
    const jobId = await dispatchOne(harness);
    const scoped = await otherBot.execute({ job_id: jobId }, ctx());
    expect(scoped.isError).toBe(true);
  });

  it('pages output and reports the next offset', async () => {
    const longLine = `{"type":"message","text":"${'y'.repeat(20_000)}"}`;
    const harness = setup({ lines: [longLine] });
    const jobId = await dispatchOne(harness);

    const first = await harness.tools.output.execute({ job_id: jobId, limit: 32 }, ctx());
    expect(first.isError).toBeFalsy();
    const metadata = first.metadata as { nextOffset: number; totalBytes: number; eof: boolean };
    expect(metadata.nextOffset).toBe(32);
    expect(metadata.totalBytes).toBeGreaterThan(20_000);
    expect(metadata.eof).toBe(false);
    expect((first.content[0] as { text: string }).text).toContain('bytes 0–32 of');

    const second = await harness.tools.output.execute(
      { job_id: jobId, offset: metadata.nextOffset, limit: 16 },
      ctx(),
    );
    expect((second.metadata as { nextOffset: number }).nextOffset).toBe(48);
  });

  it('cancels a running job and names the pid it signalled', async () => {
    const harness = setup({ hang: true });
    const dispatched = await harness.tools.run.execute(runArgs(), ctx());
    const jobId = String((dispatched.metadata as { jobId: string }).jobId);

    const result = await harness.tools.cancel.execute({ job_id: jobId }, ctx());
    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('cancelled');
    expect(text).toContain('Signalled local ssh pid');
    expect(harness.repo.findById(jobId)?.status).toBe('cancelled');
  });

  it('refuses to cancel a job that already finished', async () => {
    const harness = setup({ lines: CODEX_LINES });
    const jobId = await dispatchOne(harness);
    const result = await harness.tools.cancel.execute({ job_id: jobId }, ctx());
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('not running here');
  });
});

describe('worker_exec', () => {
  it('applies the same wait ceiling as worker_run', async () => {
    // `wait` exists for short work; without a ceiling an exec could block for the
    // whole wall clock - including time queued behind another job.
    const { tools, transport } = setup({ lines: ['ok'] });

    const noTimeout = await tools.exec.execute({ script: 'Get-Date', wait: true }, ctx());
    expect(noTimeout.isError).toBe(true);
    expect((noTimeout.content[0] as { text: string }).text).toContain('timeout_ms <= 60000');

    const tooLong = await tools.exec.execute(
      { script: 'Get-Date', wait: true, timeout_ms: 600_000 },
      ctx(),
    );
    expect(tooLong.isError).toBe(true);
    expect(transport.requests).toHaveLength(0);
  });

  it('sends the script on stdin, never in the command line', async () => {
    const { tools, transport, repo } = setup({ lines: ['Installed: 7-Zip'], resolveAfterMs: 5 });

    const result = await tools.exec.execute(
      { script: 'winget install --id 7zip.7zip --silent', cwd: 'E:/Code' },
      ctx(),
    );

    expect(result.isError).toBeFalsy();
    const request = transport.requests[0];
    expect(request.prompt).toBe('winget install --id 7zip.7zip --silent');
    expect(request.command).toContain('--exec-file -');
    expect(request.command).not.toContain('winget');
    const jobId = String((result.metadata as { jobId: string }).jobId);
    expect(repo.findById(jobId)?.harness).toBe('exec');
  });

  it('defaults cwd to the worker’s first workspace root, so the model needs no path', async () => {
    const { tools, transport, repo } = setup({ lines: ['ok'], resolveAfterMs: 5 });
    const result = await tools.exec.execute({ script: 'Get-Date' }, ctx());
    const jobId = String((result.metadata as { jobId: string }).jobId);
    // The row records the resolved directory the job actually ran in.
    expect(repo.findById(jobId)?.cwd).toContain('Code');
    expect(transport.requests[0].command).toContain('--cwd');
  });

  it('anchors the task in the tool metadata, with the row’s derived title', async () => {
    // `title` is optional for exec: the plane derives one from the script and
    // the tool metadata reports what the row stored, so the card and the job
    // page never disagree.
    const { tools, repo } = setup({ lines: ['ok'], resolveAfterMs: 5 });
    const result = await tools.exec.execute({ script: 'Get-Date' }, ctx());
    const jobId = String((result.metadata as { jobId: string }).jobId);

    expect((result.metadata as { workerTask?: unknown }).workerTask).toEqual({
      jobId,
      title: repo.findById(jobId)?.title,
    });
  });

  it('relays the elevation refusal instead of dispatching in silence', async () => {
    // `allow_elevated` is false in this fixture: the answer must be the reason,
    // not a job that starts and then fails on a UAC prompt.
    const { tools, transport } = setup({ lines: ['ok'] });
    const result = await tools.exec.execute(
      { script: 'msiexec /i x.msi /qn', elevated: true },
      ctx(),
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('elevation_not_allowed');
    expect(transport.requests).toHaveLength(0);
  });
});
