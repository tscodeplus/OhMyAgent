/**
 * `/bot` — the chat-side control surface for the bot layer (§11).
 *
 * Verbs, all of them reads of state the layer already persists, plus two writes
 * (`switch` rebinds this chat, `continue` dispatches one more job):
 *
 *   /bot list                          which bots exist, and which one owns this chat
 *   /bot switch <id>                   rebind this chat
 *   /bot job <id>                      one job's state and last lines
 *   /bot continue <id> [prompt]        run another turn of that job's harness session
 *   /bot kill <id|--all>               stop a job (or every job this chat has running)
 *   /bot health [worker]               one ssh probe per worker: node + each harness CLI
 *
 * `/bot health` is the one verb that leaves the phone (§13 step 0). It is still a
 * read: nothing is started on the worker, and the only write is `workers.status`
 * / `last_seen_at`, which is what makes the next question cheap. `/bot continue`
 * is the one verb that starts work, and it starts it exactly the way `worker_run`
 * does — same plane, same guards, same policy budget — so a resumed job is
 * indistinguishable from a dispatched one in the ledger.
 *
 * The dependencies are passed in (`CommandDeps.bots`) rather than imported as
 * singletons: with `bots:` absent the whole layer is never constructed, and the
 * command has to be able to say so instead of pretending the bot list is empty
 * (§17.1, same rule `/note` follows when `notes.enabled` is false).
 *
 * Replies come back as `CommandResult.reply` — the channels' existing reply
 * plumbing owns delivery, so the same command works on Feishu, QQ, Telegram,
 * WeChat and the WebUI without a second code path.
 */

import { i18n } from '../i18n/index.js';
import { formatElapsed } from '../channel/reply-dispatcher-base.js';
import { inferChannel } from '../memory/session-channel.js';
import type { BotRouter } from '../channel/bot-router.js';
import type { WorkerPlane } from '../bots/worker-plane.js';
import type { WorkerHealthProbe, WorkerProbeResult } from '../bots/health.js';
import { getHarnessAdapter } from '../bots/adapter-registry.js';
import type { WorkerJobRepository } from '../memory/repositories/worker-job-repository.js';

/**
 * The prompt a bare `/bot continue <id>` sends.
 *
 * Not localized: it is an instruction to the harness on the worker, not copy the
 * user reads, and a harness conversation is one language of work whichever
 * locale this deployment renders in.
 */
const CONTINUE_PROMPT = 'Continue the previous task from where you left off.';

/**
 * What `/bot` needs from the layer. All four are absent while `bots.enabled` is
 * false — the layer builds them in one guarded mount block (bootstrap §17.2).
 */
export interface BotCommandDeps {
  router: BotRouter;
  plane: WorkerPlane;
  health: WorkerHealthProbe;
  jobs: WorkerJobRepository;
}

export interface BotCommandContext {
  sessionKey: string;
  chatId?: string;
  /** Channel id as the adapter reported it; derived from the session key when absent. */
  channel?: string;
  /**
   * The triggering message's id. `/bot continue` records it as the new job's
   * `trigger_msg`, which is what opens QQ's passive window for that job's updates.
   */
  messageId?: string;
}

/** The channel this command was typed in, or `undefined` when it cannot be told. */
function resolveChannel(ctx: BotCommandContext): string | undefined {
  if (ctx.channel) return ctx.channel;
  const inferred = inferChannel(ctx.sessionKey, ctx.chatId);
  return inferred === 'unknown' ? undefined : inferred;
}

export async function handleBotCommand(
  args: string,
  ctx: BotCommandContext,
  deps: BotCommandDeps | undefined,
): Promise<{ reply: string }> {
  if (!deps) return { reply: i18n.t('bots:off') };

  const parts = args.trim().split(/\s+/).filter(Boolean);
  const verb = (parts[0] ?? '').toLowerCase();
  const rest = parts.slice(1);
  const channel = resolveChannel(ctx);
  const chatId = ctx.chatId;

  switch (verb) {
    case 'list':
      return { reply: listBots(deps, channel, chatId) };
    case 'switch':
    case 'use':
      return { reply: switchBot(deps, rest[0], channel, chatId) };
    case 'job':
    case 'status':
      return { reply: describeJob(deps, rest[0], channel, chatId) };
    case 'continue':
    case 'resume':
      return {
        reply: await continueJob(deps, rest, channel, chatId, ctx.messageId),
      };
    case 'kill':
    case 'cancel':
      return { reply: await killJobs(deps, rest[0], channel, chatId) };
    case 'health':
    case 'ping':
      return { reply: await describeHealth(deps, rest[0], channel, chatId) };
    default:
      return { reply: i18n.t('bots:usage') };
  }
}

function listBots(deps: BotCommandDeps, channel?: string, chatId?: string): string {
  const bots = deps.router.list();
  if (bots.length === 0) return i18n.t('bots:list.empty');

  const current = channel && chatId ? deps.router.resolve(channel, chatId) : undefined;
  const lines = bots.map((bot) =>
    i18n.t('bots:list.item', {
      name: bot.name,
      id: bot.id,
      agent: bot.agentId,
      mark: current?.id === bot.id ? i18n.t('bots:list.current') : '',
    }),
  );
  return [i18n.t('bots:list.header'), ...lines].join('\n');
}

function switchBot(
  deps: BotCommandDeps,
  botId: string | undefined,
  channel: string | undefined,
  chatId: string | undefined,
): string {
  if (!botId) return i18n.t('bots:switch.usage');
  if (!channel || !chatId) return i18n.t('bots:switch.noChat');

  const bot = deps.router.bind(channel, chatId, botId);
  if (!bot) return i18n.t('bots:switch.unknown', { id: botId });
  return i18n.t('bots:switch.done', { name: bot.name, id: bot.id });
}

/**
 * `/bot continue <jobId> [prompt]` — one more turn of an earlier job's session.
 *
 * The resume machinery already exists: the harness adapters translate
 * `session_ref` into `--resume` / `--session-id` (§7.3), so this verb only has to
 * answer the two questions that would otherwise start a *fresh* session and look
 * like a resume: does the job have a session, and can its harness continue one?
 * It then dispatches through the same plane as `worker_run`, which means the
 * policy budget, the `(worker, cwd)` lock and the chat updates all apply.
 */
async function continueJob(
  deps: BotCommandDeps,
  rest: string[],
  channel: string | undefined,
  chatId: string | undefined,
  messageId: string | undefined,
): Promise<string> {
  const jobId = rest[0];
  if (!jobId) return i18n.t('bots:continue.usage');
  if (!channel || !chatId) return i18n.t('bots:continue.notBound');
  const bot = deps.router.resolve(channel, chatId);
  if (!bot) return i18n.t('bots:continue.notBound');

  // Another bot's job is reported as unknown, not continued: the same scoping
  // `/bot job` and `/bot kill` apply.
  const row = deps.jobs.findById(jobId);
  if (!row || row.bot_id !== bot.id) return i18n.t('bots:continue.notFound', { id: jobId });
  if (!row.session_ref) return i18n.t('bots:continue.noSession', { id: jobId });

  const adapter = getHarnessAdapter(row.harness);
  if (!adapter?.supportsResume) {
    return i18n.t('bots:continue.unsupported', { harness: row.harness });
  }

  const prompt = rest.slice(1).join(' ').trim() || CONTINUE_PROMPT;
  const result = await deps.plane.run({
    botId: bot.id,
    harness: row.harness,
    prompt,
    cwd: row.cwd,
    workerId: row.worker_id,
    channel,
    chatId,
    requestedBy: row.requested_by,
    sessionRef: row.session_ref,
    triggerMsg: messageId ?? null,
  });

  if (result.status === 'rejected') {
    return i18n.t('bots:continue.refused', {
      reason: result.rejection?.reason ?? 'unknown',
    });
  }
  return i18n.t('bots:continue.started', {
    id: jobId,
    ref: row.session_ref,
    job: result.jobId,
  });
}

function describeJob(
  deps: BotCommandDeps,
  jobId: string | undefined,
  channel: string | undefined,
  chatId: string | undefined,
): string {
  if (!jobId) return i18n.t('bots:job.usage');
  const bot = channel && chatId ? deps.router.resolve(channel, chatId) : undefined;
  if (!bot) return i18n.t('bots:job.notBound');

  const view = deps.plane.getStatus(bot.id, jobId);
  if (!view) return i18n.t('bots:job.notFound', { id: jobId });

  const elapsed = formatElapsed((view.endedAt ?? Date.now()) - view.startedAt);
  const lines = [
    i18n.t('bots:job.header', { id: view.jobId, status: view.status }),
    i18n.t('bots:job.meta', { harness: view.harness, worker: view.workerId, cwd: view.cwd }),
    i18n.t('bots:job.elapsed', { elapsed }),
  ];
  if (view.exitCode !== null) lines.push(i18n.t('bots:job.exitCode', { code: view.exitCode }));
  if (view.sessionRef) lines.push(i18n.t('bots:job.session', { ref: view.sessionRef }));
  if (view.rejection) {
    lines.push(i18n.t('bots:job.rejected', { reason: view.rejection.reason }));
  }
  if (view.lastLines.trim()) {
    lines.push(i18n.t('bots:job.output', { lines: view.lastLines.trim() }));
  }
  if (view.status === 'running' || view.status === 'queued') {
    lines.push(i18n.t('bots:job.live', { id: view.jobId }));
  }
  return lines.join('\n');
}

/**
 * One probe per worker, rendered as one line each (§13 step 0 in a chat).
 *
 * A bound chat only probes the workers its bot may dispatch to — the probe is
 * scoped exactly like `worker_run` (§9.1). An unbound chat has no bot to scope
 * by, and `/bot list` already shows the whole deployment, so it sees every
 * configured worker.
 */
async function describeHealth(
  deps: BotCommandDeps,
  workerId: string | undefined,
  channel: string | undefined,
  chatId: string | undefined,
): Promise<string> {
  const bot = channel && chatId ? deps.router.resolve(channel, chatId) : undefined;
  const results = workerId
    ? [await deps.health.probe(workerId, bot?.id)]
    : await deps.health.probeAll(bot?.id);

  if (results.length === 0) return i18n.t('bots:health.empty');
  // `unknown` is the probe's answer to an id that is not in `workers:` (or not in
  // this bot's allowlist), not a health verdict — report it as the bad id it is.
  const unknown = results.find((result) => result.status === 'unknown');
  if (unknown) return i18n.t('bots:health.unknownWorker', { id: unknown.workerId });

  const lines = results.map((result) => {
    const details = harnessDetails(result);
    if (result.status !== 'ok') {
      const lastSeenAt = deps.health.lastSeenAt(result.workerId);
      details.push(
        result.timedOut
          ? i18n.t('bots:health.timedOut', { ms: result.elapsedMs })
          : lastSeenAt === null
            ? i18n.t('bots:health.neverSeen')
            : i18n.t('bots:health.seen', { ago: formatElapsed(Date.now() - lastSeenAt) }),
      );
      if (result.error) details.push(i18n.t('bots:health.reason', { error: result.error }));
    }
    return i18n.t('bots:health.item', {
      worker: result.workerId,
      status: i18n.t(`bots:health.status.${result.status}`),
      details: details.join(' · '),
    });
  });
  return [i18n.t('bots:health.header'), ...lines].join('\n');
}

/** `node` plus one fragment per harness — the part of the line that is not the verdict. */
function harnessDetails(result: WorkerProbeResult): string[] {
  return [
    result.nodePresent
      ? i18n.t('bots:health.node', { version: result.nodeVersion ?? '?' })
      : i18n.t('bots:health.nodeMissing'),
    ...result.harnesses.map((harness) =>
      harness.present
        ? i18n.t('bots:health.harnessOk', {
            harness: harness.harness,
            version: harness.version ?? '?',
          })
        : i18n.t('bots:health.harnessMissing', { harness: harness.harness }),
    ),
  ];
}

async function killJobs(
  deps: BotCommandDeps,
  target: string | undefined,
  channel: string | undefined,
  chatId: string | undefined,
): Promise<string> {
  if (!target) return i18n.t('bots:kill.usage');
  if (!channel || !chatId) return i18n.t('bots:kill.notBound');
  const bot = deps.router.resolve(channel, chatId);
  if (!bot) return i18n.t('bots:kill.notBound');

  if (target === '--all' || target === 'all') {
    const live = deps.jobs
      .listByChat(channel, chatId, 50)
      .filter(
        (row) => row.bot_id === bot.id && (row.status === 'queued' || row.status === 'running'),
      );
    if (live.length === 0) return i18n.t('bots:kill.allEmpty');

    let stopped = 0;
    for (const row of live) {
      const result = await deps.plane.cancel(bot.id, row.id);
      if (result.cancelled) stopped += 1;
    }
    return i18n.t('bots:kill.allDone', { count: stopped });
  }

  const row = deps.jobs.findById(target);
  // A job of another bot is not this chat's to kill: report it as unknown rather
  // than leaking the existence of a job the caller cannot see.
  if (!row || row.bot_id !== bot.id) return i18n.t('bots:kill.notFound', { id: target });

  const result = await deps.plane.cancel(bot.id, target);
  if (!result.cancelled) {
    return i18n.t('bots:kill.settled', { id: target, status: result.status ?? row.status });
  }
  return i18n.t('bots:kill.done', {
    id: target,
    pid: result.killedPid === undefined ? '' : ` (pid ${result.killedPid})`,
  });
}
