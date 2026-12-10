/**
 * `/bot` — the chat-side control surface for the bot layer (§11 MVP-0 item 5).
 *
 * Four verbs, all of them reads of state the layer already persists, plus one
 * write (`switch` rebinds this chat):
 *
 *   /bot list              which bots exist, and which one owns this chat
 *   /bot switch <id>       rebind this chat
 *   /bot job <id>          one job's state and last lines
 *   /bot kill <id|--all>   stop a job (or every job this chat has running)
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
import type { WorkerJobRepository } from '../memory/repositories/worker-job-repository.js';

/**
 * What `/bot` needs from the layer. All three are absent while `bots.enabled` is
 * false — the layer builds them in one guarded mount block (bootstrap §17.2).
 */
export interface BotCommandDeps {
  router: BotRouter;
  plane: WorkerPlane;
  jobs: WorkerJobRepository;
}

export interface BotCommandContext {
  sessionKey: string;
  chatId?: string;
  /** Channel id as the adapter reported it; derived from the session key when absent. */
  channel?: string;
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
    case 'kill':
    case 'cancel':
      return { reply: await killJobs(deps, rest[0], channel, chatId) };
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
