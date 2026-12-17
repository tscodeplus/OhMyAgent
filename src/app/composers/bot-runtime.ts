/**
 * Bot runtime — the one place the bot layer is *assembled*
 * (MyDocs/BOT_FEATURE_PLAN.md §4, §6, §17.1–17.2).
 *
 * `bootstrap()` mounts this through a single guarded block: no `bots:` section,
 * or `bots.enabled: false`, and nothing below runs — no repository, no
 * `BotRouter`, no `WorkerPlane`, no SSH transport, no log line (§17.1). When the
 * layer is on, this function owns the three jobs that must happen exactly once
 * at boot:
 *
 *   1. **config → registry sync** (§5.1): `bots.items[]` and `workers[]` are
 *      upserted so the hot path can read a table instead of parsing YAML, a bot
 *      the config no longer lists is deleted (with its bindings, through the
 *      schema's cascade), and a *chat* dropped from a bot's `channels:` list loses
 *      the binding that made it route — so "removed from config.yaml" lasts past
 *      the next boot for chats as well as bots. The sync only reclaims rows it
 *      wrote itself (`source='config'`); a chat *claimed* from the WebUI's inbox
 *      (§16.6) carries `source='user'` and survives every reload and restart.
 *   2. **cross-reference validation**: a bot whose `agent:` id is not in
 *      `agents:`, or whose `workers:` id is not in `workers:`, fails here, at
 *      boot, naming both ids. Discovering it at the first message would put a
 *      typo in front of a user instead of an operator.
 *   3. **the boot sweep** (§7.5): every `running`/`queued` row is a job whose
 *      process is gone — this process just started, so nothing owns them.
 *
 * The worker tools are built *here* and handed out per (bot, turn), because they
 * must be bound to that bot's plane and to the chat that is dispatching.
 * `src/tools/registry.ts` never learns about `src/bots` (§17.2): the tools travel
 * to the agent as the turn's extra tools instead of being globally registered,
 * which would have exposed `worker_run` to every chat in the deployment.
 */

import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { AgentTool } from '../../pi-mono/agent/types.js';
import type { AppConfig, AppServices } from '../types.js';
import { createBotServices, type BotServices } from './bot-services.js';
import { BotRouter } from '../../channel/bot-router.js';
import { WorkerPlane, type WorkerJobUpdateSinkFactory } from '../../bots/worker-plane.js';
import { WorkerHealthProbe } from '../../bots/health.js';
import { SshTransport, type WorkerTransport } from '../../bots/ssh-transport.js';
import { RequesterIdentityStore } from '../../bots/requester-identity.js';
import {
  decideJobUpdateMode,
  deliverJobUpdate,
  channelCapability,
  formatJobMilestoneText,
  formatQueuedResultText,
  formatJobResultText,
  formatJobStartText,
  formatJobUpdateText,
  PASSIVE_PROGRESS_MAX_MESSAGES,
  selectMilestone,
  type JobResultQueueWriter,
  type JobUpdateSender,
  type JobUpdateTaskView,
} from '../../channel/bot-delivery.js';
import { BotResultQueueRepository } from '../../memory/repositories/bot-result-queue-repository.js';
import type { CronDeliveryRegistry } from '../../cron/delivery-registry.js';
import { createJobWaker, type JobWakeRequest } from '../../bots/job-wake.js';
import type { WorkerJobRepository } from '../../memory/repositories/worker-job-repository.js';
import type { BotRepository } from '../../memory/repositories/bot-repository.js';
import type { WorkerRepository } from '../../memory/repositories/worker-repository.js';
import { AgentToolAdapterImpl } from '../../tools/platform/agent-tool-adapter.js';
import type { AgentPolicyScope } from '../../policy/types.js';
import { createWorkerRunToolDefinition } from '../../tools/builtins/worker/run-definition.js';
import { createWorkerExecToolDefinition } from '../../tools/builtins/worker/exec-definition.js';
import { JobRecovery } from '../../bots/job-recovery.js';
import { resolveModelRef } from '../../agent/model-resolver.js';
import { createWorkerStatusToolDefinition } from '../../tools/builtins/worker/status-definition.js';
import { createWorkerOutputToolDefinition } from '../../tools/builtins/worker/output-definition.js';
import { createWorkerCancelToolDefinition } from '../../tools/builtins/worker/cancel-definition.js';
import { createWorkerHealthToolDefinition } from '../../tools/builtins/worker/health-definition.js';
import type { ToolDefinition } from '../../tools/platform/tool-definition.js';

export interface BotRuntime {
  /** `(channel, chat_id) → bot`; the only thing `src/agent/*` ever touches. */
  router: BotRouter;
  /** The one dispatcher for this process. */
  plane: WorkerPlane;
  /** The one health probe; `/bot health` and `worker_health` share it. */
  health: WorkerHealthProbe;
  /**
   * session → platform sender (`open_id` / `openid`), written by the agent
   * factory when a bot turn is assembled and read by `worker_run` for
   * `worker_jobs.requested_by` (§9.4).
   */
  requesterIdentity: RequesterIdentityStore;
  /** Job reads `/bot job` and `/bot kill --all` need. */
  workerJobRepository: WorkerJobRepository;
  /**
   * The registry and its bindings, for the WebUI (§16.3, §16.6).
   *
   * Exposed rather than re-constructed by the route module: one instance owns
   * the table's statements, and a second `BotRepository` built from the same
   * `db` would be a second owner of the same rows for no benefit.
   */
  botRepository: BotRepository;
  /** Worker rows (status / last sighting) behind the settings table (§16.6 ②). */
  workerRepository: WorkerRepository;
  /**
   * Results a channel could not push (§18), one row per job at most. The
   * WebUI's inbox can now show one, and `flushQueuedResults` is its only sender.
   */
  resultQueue: BotResultQueueRepository;
  /**
   * Deliver this chat's queued results, called on its next inbound message.
   *
   * Fire-and-forget from the inbound path: the new reply must not wait for a
   * queued send, and a failure simply leaves the row for the following message.
   * A row is deleted only after its send succeeded, so a result is never lost
   * and never repeated.
   */
  flushQueuedResults(input: {
    channel: string;
    chatId: string;
    /** This inbound message id, so QQ can answer inside the window it opened. */
    triggerMsgId?: string;
  }): Promise<void>;
  /**
   * The bot's five tools (§5.3), converted per turn through the same adapter the
   * platform registry uses, so their schemas and policy hooks are identical to
   * every other v4 definition — and bound to *(bot, turn)*, because a worker tool
   * call has to know which chat and which message dispatched it (§8, §9.4).
   */
  workerToolsFor(botId: string, turn: BotWorkerTurn): AgentTool<any>[];
  /**
   * Apply a hot-reloaded config without restarting (MyDocs §17.4).
   *
   * `bots:` / `workers:` / bindings take effect immediately; jobs already running
   * are left alone — the plane only swaps the config its *next* admission reads,
   * and a bot removed here keeps running its jobs while simply no longer routing
   * new chats.
   */
  reload(config: AppConfig): void;
  /**
   * Deliver completion notices a previous process never sent (v44).
   *
   * Rows a crash left `pending` — settled but never woken, or swept to `orphaned`
   * at boot — are re-woken oldest first, one turn at a time, bounded by `windowMs`.
   * Called from `bootstrap().start()` after the server listens; safe to call once.
   */
  recoverWakes(windowMs?: number): void;
  /**
   * Probe the workers for jobs a previous process left running, settle or watch
   * them, and leave the rest as the boot sweep marked them (§7.5).
   */
  recoverJobs(): Promise<void>;
  /** Stop this process's jobs and report the rest as `orphaned` (§7.5). */
  shutdown(): Promise<void>;
}

/**
 * The turn facts a `worker_*` call carries (§9.4, §8).
 *
 * These are the same facts the tool pipeline hands every other tool through
 * `getContextOverrides` (`tool-pipeline.ts`, Stage 4). Without them a worker tool
 * runs on `DEFAULT_POLICY_SCOPE` — no `botLayer` key, so the policy gate denies
 * it under any mode but `bypass` — and writes `channel='unknown'` with a null
 * `trigger_msg` into the audit row.
 */
export interface BotWorkerTurn {
  sessionId?: string;
  /** The message that dispatched the job — QQ's passive window (§8). */
  messageId?: string;
  channel?: string;
  chatId?: string;
  agentId?: string;
  /** The turn's scope, i.e. the bot-marked scope the pipeline filters with. */
  policyScope: AgentPolicyScope;
}

export interface BotRuntimeInput {
  config: AppConfig;
  db: Database.Database;
  logger: Logger;
  /** Resolves a bot's `agent:` id — the boot-time cross-reference check. */
  resolveAgent: (agentId: string) => { id: string } | undefined;
  /**
   * The registry every channel registers its cron client into — the same plumbing
   * `JobRunner.deliverNow` pushes cron results through (§8). Absent in tests and
   * in any caller that has no channels, which leaves the layer exactly as inert
   * as it was before job updates existed.
   */
  jobDelivery?: CronDeliveryRegistry;
  /** Test seam; defaults to {@link SshTransport}. */
  transport?: WorkerTransport;
  /** Needed only to build the tool adapter (policy hooks + services access). */
  policyCenter: AppServices['policyCenter'];
  getServices: () => AppServices | undefined;
}

/**
 * Assemble the layer, or return `undefined` while it is off.
 *
 * Everything the caller passes is already-constructed bootstrap state; nothing
 * here reaches the network, and the only I/O is the registry upsert + the sweep.
 */
/**
 * How long a completion notice stays deliverable across a restart (v44).
 *
 * 24 h because the notice is only useful while the conversation is still waiting
 * for it: a job that settled while the phone was off for a weekend has been
 * answered by a human by the time the gateway comes back, and a wake turn for it
 * would be an answer to a question nobody is holding any more.
 */
const WAKE_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

export function createBotRuntime(input: BotRuntimeInput): BotRuntime | undefined {
  const { config, db, logger, resolveAgent, policyCenter, getServices, jobDelivery } = input;
  const botServices: BotServices | undefined = createBotServices({ config, db, logger });
  if (!botServices) return undefined;

  const synced = syncRegistry(config, botServices, resolveAgent);
  logger.info(
    {
      bots: synced.bots,
      workers: synced.workers,
      removed: synced.removed.length,
      reclaimed: synced.reclaimed,
    },
    '[bots] registry synced from config.yaml',
  );

  const requesterIdentity = new RequesterIdentityStore();
  // One row per job at most: the table's primary key is the job id, so a
  // result retried after a failed wake replaces itself instead of repeating.
  const resultQueue = new BotResultQueueRepository(db);

  const router = new BotRouter({ botRepository: botServices.botRepository, logger });
  // One transport for the plane and the probe: it owns the ControlMaster socket
  // directory, and both callers reach the same worker with the same key and port
  // (they share `toSshTarget`), so they share the multiplexed connection too.
  const transport = input.transport ?? new SshTransport({ logger });

  /**
   * Wake the conversation a job came from, once the job has settled (§16.3).
   *
   * Built even without a delivery registry: the wake runs a turn, and its answer
   * is persisted regardless of whether a client exists to be told about it.
   * `getServices()` is read per call — bootstrap finishes wiring `agentService`
   * after this layer exists, and a wake can only happen after a job has run.
   */
  const wakeJob = createJobWaker(
    {
      logger,
      // `isTurnActive`, not `isRunning`: a job settles while the dispatching turn is
      // usually *inside a tool*, and `isStreaming` is false then — the wake would
      // look at an idle session, call `execute()`, and throw `SessionBusyError`.
      isBusy: (sessionId) => getServices()?.agentService?.isTurnActive(sessionId) ?? true,
      notifyRunning: (request, text) =>
        getServices()?.agentService?.notifyRunning(
          request.sessionId,
          text,
          'job_result',
          request.elapsedMs,
          request.jobId,
          request.status,
          request.title,
        ) ?? false,
      alreadyAnswered: (jobId) => plane.wasAnswered(jobId),
      recordWake: (jobId, state, note) =>
        botServices.workerJobRepository.markWake(jobId, state, note ?? null),
      shouldWake: (row) => {
        const bot = config.bots?.items?.find((item) => item.id === row.bot_id);
        return bot ? bot.policy.wake_on_completion !== false : true;
      },
      runTurn: async (request: JobWakeRequest, text: string) => {
        const services = getServices();
        if (!services?.agentService) throw new Error('agent service is not wired yet');
        // A wake is another turn in the *same* conversation, so the model and
        // reasoning level the operator picked in the chat input have to keep
        // applying. They are pinned on the session by the chat route, not carried
        // by the dispatch that started the job: re-reading them here is what keeps
        // the post-"job finished" answer in the model the thread was started with
        // instead of silently dropping back to the default.
        const pinnedModel = services.agentService.getSessionModel(request.sessionId);
        const model = pinnedModel ? resolveModelRef(pinnedModel, config) : undefined;
        if (pinnedModel && !model) {
          logger.warn(
            { model: pinnedModel, sessionId: request.sessionId },
            '[bots] pinned model could not be resolved — the wake falls back to the agent default',
          );
        }
        const reasoningLevel = services.agentService.getSessionReasoningLevel(request.sessionId);
        const agent = await services.agentService.execute(text, {
          sessionId: request.sessionId,
          chatId: request.chatId,
          channel: request.channel,
          ...(model ? { model } : {}),
          ...(reasoningLevel ? { reasoningLevel } : {}),
          silenceReply: true,
          guardKind: 'job_result',
          guardElapsedMs: request.elapsedMs,
          guardId: request.jobId,
          guardTitle: request.title,
        });
        return lastAssistantText(agent);
      },
      deliver: async (request, text) => {
        const client = jobDelivery?.get(request.channel);
        if (!client) {
          logger.debug(
            { jobId: request.jobId, channel: request.channel },
            '[bots] wake answered in-session; no delivery client to notify',
          );
          return;
        }
        // A transcript client rereads what the turn already persisted; a push-only
        // channel gets the reply as one message.
        if (client.deliverAgentAnswer) {
          await client.deliverAgentAnswer({
            chatId: request.chatId,
            sessionId: request.sessionId,
          });
          return;
        }
        await client.deliverNotice?.({ chatId: request.chatId, text });
      },
    },
    (jobId) => botServices.workerJobRepository.findById(jobId),
  );

  /** Set by `shutdown()`; a settled job then keeps its `pending` wake for the next boot. */
  let shuttingDown = false;

  const plane = new WorkerPlane({
    config,
    logger,
    workerJobRepository: botServices.workerJobRepository,
    transport,
    // No registry → no job updates: nothing is constructed, and the plane behaves
    // exactly as it did before chat delivery existed.
    ...(jobDelivery
      ? {
          jobUpdates: createJobUpdates(
            jobDelivery,
            logger,
            (jobId) => {
              // A process that is going down cannot run a turn: the plane has already
              // written `pending` (v44), and the next boot delivers the notice with
              // the status the shutdown sweep gives the row (`orphaned`).
              if (shuttingDown) {
                logger.debug({ jobId }, '[bots] wake deferred to the next boot');
                return;
              }
              // Fire-and-forget by design: the wake runs a whole agent turn, and the
              // plane's sink chain must not be held open by it. `wakeJob` absorbs its
              // own failures — a push is a side effect of the job, never a dependency.
              void wakeJob(jobId).catch((err: unknown) => {
                logger.warn({ err, jobId }, '[bots] wake task failed');
              });
            },
            // The result could not be pushed: keep it for the chat's next inbound
            // message (§18). Progress and milestones are never queued.
            (result) => {
              try {
                resultQueue.enqueue(result);
              } catch (err) {
                logger.warn({ err, jobId: result.jobId }, '[bots] could not queue a result');
              }
            },
          ),
        }
      : {}),
  });
  const health = new WorkerHealthProbe({
    config,
    logger,
    workerRepository: botServices.workerRepository,
    transport,
  });

  // The definitions are pure and per bot id; the *adapters* cannot be, because
  // `getContextOverrides` closes over one turn's identity.
  const workerDefinitionsByBot = new Map<string, ToolDefinition[]>();
  const definitionsFor = (botId: string): ToolDefinition[] => {
    const cached = workerDefinitionsByBot.get(botId);
    if (cached) return cached;
    const deps = { plane, health, botId, requester: requesterIdentity };
    const definitions: ToolDefinition[] = [
      createWorkerRunToolDefinition(deps),
      createWorkerExecToolDefinition(deps),
      createWorkerStatusToolDefinition(deps),
      createWorkerOutputToolDefinition(deps),
      createWorkerCancelToolDefinition(deps),
      createWorkerHealthToolDefinition(deps),
    ];
    workerDefinitionsByBot.set(botId, definitions);
    return definitions;
  };
  const workerToolsFor = (botId: string, turn: BotWorkerTurn): AgentTool<any>[] => {
    // A fresh adapter per turn: one shared instance would hold whichever turn
    // set its overrides last, so a second concurrent bot session would hand this
    // one's dispatch the other's chat, message id and policy scope.
    const adapter = new AgentToolAdapterImpl({
      policyCenter,
      getServices,
      getContextOverrides: () => ({
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        channel: turn.channel,
        chatId: turn.chatId,
        agentId: turn.agentId,
        policyScope: turn.policyScope,
      }),
    });
    return definitionsFor(botId).map(
      (definition) => adapter.toAgentTool(definition) as AgentTool<any>,
    );
  };

  // §7.5: rows left `running` by a previous process have no owner here.
  //
  // They also owe their conversation an answer: the process died before the wake
  // could run, so the row is stamped `pending` and `recoverWakes()` reports the
  // interruption once the server is up. Without this the operator's transcript
  // simply stops on "Still running…" and nothing ever says otherwise.
  const interruptedRows = botServices.workerJobRepository.listLive();
  const orphanedIds = interruptedRows.map((row) => row.id);
  const orphaned = botServices.workerJobRepository.orphanLive();
  if (orphaned > 0) {
    logger.warn(
      { jobs: orphaned },
      '[bots] jobs left running by a previous process were marked orphaned',
    );
    for (const jobId of orphanedIds) {
      try {
        botServices.workerJobRepository.markWake(jobId, 'pending');
      } catch (err) {
        logger.warn({ err, jobId }, '[bots] could not mark an interrupted job for its notice');
      }
    }
  }

  // §7.5: the sweep above is the pessimistic answer. The worker is asked before
  // that answer is told to anyone: a job that finished on its own after the phone
  // died is settled with the worker's real verdict, and one still running there is
  // re-attached to instead of being declared lost. Runs from `recoverJobs()` after
  // the server listens — the wake it may trigger is a whole agent turn.
  const recovery = new JobRecovery({
    probe: (jobId) => plane.probeJob(jobId),
    jobs: botServices.workerJobRepository,
    logger,
    wake: (jobId) => wakeJob(jobId),
  });

  /** Chats whose queue is being delivered right now; a second inbound message waits. */
  const flushingChats = new Set<string>();

  return {
    router,
    plane,
    health,
    requesterIdentity,
    workerJobRepository: botServices.workerJobRepository,
    botRepository: botServices.botRepository,
    workerRepository: botServices.workerRepository,
    resultQueue,
    async flushQueuedResults({ channel, chatId, triggerMsgId }): Promise<void> {
      if (!jobDelivery) return;
      const key = `${channel}:${chatId}`;
      if (flushingChats.has(key)) return;
      const rows = resultQueue.listForChat(channel, chatId);
      if (rows.length === 0) return;
      const client = jobDelivery.get(channel);
      if (!client) return;
      flushingChats.add(key);
      try {
        for (const row of rows) {
          const text = formatQueuedResultText(row.text);
          try {
            if (client.deliverJobUpdate) {
              await client.deliverJobUpdate({
                chatId,
                text,
                jobId: row.job_id,
                phase: 'final',
                mode: triggerMsgId ? 'passive' : 'active',
                ...(triggerMsgId ? { triggerMsgId } : {}),
              });
            } else if (client.deliverNotice) {
              await client.deliverNotice({ chatId, text });
            } else {
              logger.debug(
                { channel, chatId },
                '[bots] channel has no path for a queued result — keeping it',
              );
              return;
            }
          } catch (err) {
            resultQueue.recordFailure(row.job_id, err instanceof Error ? err.message : String(err));
            logger.warn(
              { err, jobId: row.job_id, channel, chatId },
              '[bots] queued result still could not be delivered',
            );
            continue;
          }
          // Only a successful send deletes the row: a failed one is retried on the
          // chat's next message instead of being lost.
          resultQueue.markDelivered(row.job_id);
          logger.info({ jobId: row.job_id, channel, chatId }, '[bots] queued result delivered');
        }
      } finally {
        flushingChats.delete(key);
      }
    },
    workerToolsFor,
    /**
     * Ask the workers what happened to the jobs a previous process left running.
     *
     * Called once from `bootstrap().start()` **before** {@link recoverWakes}: a row
     * recovery settles carries the worker's real exit code and tail, and the wake
     * after it should report that instead of "outcome unknown". Bounded and
     * non-fatal — a worker that cannot be reached leaves the sweep's verdict.
     */
    async recoverJobs(): Promise<void> {
      if (interruptedRows.length === 0) return;
      try {
        const report = await recovery.recover(interruptedRows);
        if (report.settled > 0 || report.watching > 0) {
          logger.info(report, '[bots] jobs recovered from the worker state files');
        }
      } catch (err) {
        logger.warn({ err }, '[bots] job recovery failed — keeping the boot sweep verdicts');
      }
    },
    /**
     * Deliver the notices a dead process never got to send (v44).
     *
     * A job whose row says `pending` settled while nothing was listening — the
     * gateway was killed between the row write and the wake, or the whole phone
     * went down with the job. Boot already marked those rows `orphaned`; this runs
     * the wakes, oldest first, one at a time so a reboot does not fire five turns
     * at once. Called from `bootstrap().start()` after the server is listening: the
     * wake needs the agent service and the channels, and neither is ready earlier.
     *
     * Bounded by `windowMs` (default 24 h): a notice for a conversation that has
     * moved on is noise, and `retireStaleWakes` marks those `skipped` so a restart
     * does not reconsider them.
     */
    recoverWakes(windowMs: number = WAKE_RECOVERY_WINDOW_MS): void {
      const cutoff = Date.now() - windowMs;
      let stale = 0;
      try {
        stale = botServices.workerJobRepository.retireStaleWakes(cutoff);
        if (stale > 0) {
          logger.info({ jobs: stale }, '[bots] stale completion notices retired');
        }
      } catch (err) {
        logger.warn({ err }, '[bots] could not retire stale completion notices');
      }
      let pending: ReturnType<typeof botServices.workerJobRepository.listPendingWakes> = [];
      try {
        pending = botServices.workerJobRepository.listPendingWakes(cutoff);
      } catch (err) {
        logger.warn({ err }, '[bots] could not read pending completion notices');
        return;
      }
      if (pending.length === 0) return;
      logger.info(
        { jobs: pending.length, ids: pending.map((row) => row.id) },
        '[bots] delivering completion notices left by a previous process',
      );
      const runAll = async (): Promise<void> => {
        for (const row of pending) {
          try {
            await wakeJob(row.id);
          } catch (err) {
            logger.warn({ err, jobId: row.id }, '[bots] recovered wake failed');
          }
        }
      };
      runAll().catch((err: unknown) => {
        logger.warn({ err }, '[bots] completion-notice recovery failed');
      });
    },
    /**
     * Hot reload (§17.4).
     *
     * The registry is re-materialised from the new config (new/changed/removed
     * bots and workers, new bindings), and the plane and probe swap the config
     * they admit from. Nothing is torn down: the transports, the router object
     * and every live job keep running — a config save while a 20-minute job is on
     * the wire must not turn it into an `orphaned` row. One log line, because a
     * reload the operator cannot find in the log is a reload they cannot trust.
     */
    reload(nextConfig: AppConfig): void {
      try {
        const synced = syncRegistry(nextConfig, botServices, resolveAgent);
        plane.updateConfig(nextConfig);
        health.updateConfig(nextConfig);
        logger.info(
          {
            bots: synced.bots,
            workers: synced.workers,
            removed: synced.removed,
            reclaimed: synced.reclaimed,
            live: botServices.workerJobRepository.listLive().length,
          },
          '[bots] runtime reloaded',
        );
      } catch (err) {
        // A config that cannot be materialised (e.g. a bot pointing at a deleted
        // agent) keeps the previous registry: the running layer must not be
        // replaced by a broken one, and the operator gets the reason in the log.
        logger.warn({ err }, '[bots] runtime reload failed — keeping the previous config');
      }
    },
    /**
     * Graceful stop.
     *
     * The transports are terminated first (§7.5's SIGTERM → SIGKILL), and the
     * rows the plane settles are then recorded as `orphaned` instead of
     * `cancelled`: the process stopping is not a user cancelling, and the job
     * history is the only place that distinction survives. `orphanLive()`
     * afterwards catches rows no live handle owned at all.
     */
    async shutdown(): Promise<void> {
      shuttingDown = true;
      recovery.stop();
      const liveIds = botServices.workerJobRepository.listLive().map((row) => row.id);
      await plane.shutdown();
      const endedAt = Date.now();
      for (const jobId of liveIds) {
        botServices.workerJobRepository.update(jobId, { status: 'orphaned', endedAt });
      }
      const swept = botServices.workerJobRepository.orphanLive(endedAt);
      if (liveIds.length > 0 || swept > 0) {
        logger.info(
          { jobs: liveIds.length, swept },
          '[bots] worker plane stopped; live jobs marked orphaned',
        );
      }
    },
  };
}

/**
 * Materialise `bots:` / `workers:` into their tables (§5.1).
 *
 * Upsert for both, plus two deletes, and the pair is what makes "removed from
 * config.yaml" mean something: a bot the config no longer lists is removed (with
 * its bindings, through the schema's `ON DELETE CASCADE`), and a chat dropped from
 * a bot's `channels:` list loses its binding through the reconcile below. Without
 * the second delete the row outlives the config entry — the row is what the router
 * resolves, so the chat kept answering as that bot after a restart while
 * `/api/bots/bindings` reported the row as no longer coming from the config.
 *
 * The reconcile only ever touches `source='config'` rows: a chat claimed from the
 * WebUI inbox (§16.6) is a `'user'` row, so it survives every reload and restart
 * even though `bots.items[].channels` never listed it.
 *
 * Every write happens after the whole section has been validated: a reload is
 * all-or-nothing. Failing halfway would leave the table holding part of the new
 * config while `reload()` keeps the previous plane config — two views of one
 * layer that disagree, with the router admitting bots the plane cannot serve.
 */
/**
 * The reply of a wake turn: its last assistant text, or '' when it produced none.
 *
 * `execute` resolves with the live Agent, whose transcript already holds the
 * answer — a silent turn has no dispatcher to have collected it.
 */
function lastAssistantText(agent: { state: { messages: Array<Record<string, any>> } }): string {
  const messages = agent.state?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    return parts
      .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
      .map((part: any) => part.text as string)
      .join('\n')
      .trim();
  }
  return '';
}

function syncRegistry(
  config: AppConfig,
  botServices: BotServices,
  resolveAgent: BotRuntimeInput['resolveAgent'],
): { bots: number; workers: number; removed: string[]; reclaimed: number } {
  const configured = config.bots?.items ?? [];
  const workers = config.workers ?? [];

  // The cross-references are a boot-time error, not a first-message surprise: a
  // bot whose persona source does not exist answers with the wrong agent, and a
  // bot naming a worker that does not exist cannot dispatch at all (§17.2).
  const workerIds = new Set(workers.map((worker) => worker.id));
  for (const bot of configured) {
    if (!resolveAgent(bot.agent)) {
      throw new Error(
        `bots.items[] entry '${bot.id}' references unknown agent '${bot.agent}' — ` +
          'add it to `agents:` or fix the id in config.yaml',
      );
    }
    for (const workerId of bot.workers) {
      if (workerIds.has(workerId)) continue;
      throw new Error(
        `bots.items[] entry '${bot.id}' references unknown worker '${workerId}' — ` +
          'add it to `workers:` or fix the id in config.yaml',
      );
    }
  }

  for (const worker of workers) {
    botServices.workerRepository.upsert({
      id: worker.id,
      host: worker.host,
      port: worker.port,
      sshUser: worker.user,
      keyRef: worker.key_path,
      os: worker.os,
      harnesses: worker.harnesses,
    });
  }

  let reclaimed = 0;
  for (const bot of configured) {
    botServices.botRepository.upsert({
      id: bot.id,
      name: bot.name,
      agentId: bot.agent,
      personaAppend: bot.persona_append,
      memoryScope: bot.memory_scope,
      policyJson: JSON.stringify(bot.policy),
    });
    for (const binding of bot.channels) {
      botServices.botRepository.bind({
        channel: binding.channel,
        chatId: binding.chat,
        botId: bot.id,
        // Provenance is what lets the reconcile below delete this row later: a
        // binding written here belongs to the file, not to a person.
        source: 'config',
      });
    }
    // The reconcile: the bot's config-sourced bindings that `channels:` no longer
    // lists are exactly the chats this sync has released. A claimed chat is not a
    // candidate (it is `'user'`), and a chat the config lists for another bot was
    // just moved there by the `bind` above, so it is not in this bot's list either.
    reclaimed += botServices.botRepository.removeStaleConfigBindings(
      bot.id,
      bot.channels.map((binding) => ({ channel: binding.channel, chatId: binding.chat })),
    );
  }

  // A bot the file no longer lists stops routing here: the row is what the
  // router resolves a binding to, so removing it is the removal.
  const listed = new Set(configured.map((bot) => bot.id));
  const removed: string[] = [];
  for (const row of botServices.botRepository.list()) {
    if (listed.has(row.id)) continue;
    if (botServices.botRepository.remove(row.id)) removed.push(row.id);
  }

  return { bots: configured.length, workers: config.workers?.length ?? 0, removed, reclaimed };
}

/**
 * The plane's chat sink, built on the registry every channel already registers
 * its cron client into (§8).
 *
 * Three things are deliberate:
 *
 *  - **one delivery at a time, per job.** Updates are produced by the harness
 *    stream and consumed by a network call; letting them race would reorder the
 *    chat (and QQ counts a passive reply per message, so the order is visible).
 *    The chain is created per job by the factory, so it needs no bookkeeping and
 *    dies with the job.
 *  - **the WebUI keeps its stream; IM gets three shapes (§18).** A client with
 *    `taskView` (the WebUI) receives every throttled update exactly as before.
 *    A text-only chat receives at most one start line, milestone lines for
 *    stages that ended after lasting a minute (passive window only, max three,
 *    three minutes apart) and the result. QQ's passive window allows five
 *    messages, so start + three milestones + result is the whole budget.
 *  - **a failure is logged, never rethrown into the job.** `deliverJobUpdate`
 *    already swallows channel errors; the chain is also terminated with a
 *    `catch`, so one rejection cannot chain every later update for that job off a
 *    rejected promise and silently drop the completion.
 *
 * Exported for its own test: the per-job state (the passive-send count) is the
 * only thing here that a plane-level test cannot reach, because the plane emits
 * progress on a wall clock the runtime does not let a test advance.
 */
export function createJobUpdates(
  registry: CronDeliveryRegistry,
  logger: Logger,
  /**
   * Called once, after a job's completion has reached the chat (§16.3). The waker
   * needs the settled row, which the plane has just written, so it is handed the
   * id rather than the plan.
   */
  onFinished?: (jobId: string) => void,
  /**
   * Where a result goes when its chat cannot be reached: a channel with no
   * proactive push (WeChat) or a send that failed (QQ's quota). The queue
   * delivers it on that chat's next inbound message; progress is never queued.
   */
  enqueue?: JobResultQueueWriter,
): WorkerJobUpdateSinkFactory {
  const send: JobUpdateSender = async (target) => {
    const client = registry.get(target.channel);
    if (!client) {
      throw new Error(`no delivery client registered for channel '${target.channel}'`);
    }
    if (client.deliverJobUpdate) {
      await client.deliverJobUpdate({
        chatId: target.chatId,
        text: target.text,
        jobId: target.jobId,
        phase: target.phase,
        mode: target.mode,
        ...(target.triggerMsgId ? { triggerMsgId: target.triggerMsgId } : {}),
        ...(target.task ? { task: target.task } : {}),
      });
      return;
    }
    // Feishu / Telegram / WeChat address a chat by id and only have the plain-text
    // push a job update is (`deliverNotice`, the system-notice one-liner) — the
    // same body the cron path writes without the model footer. Only the
    // completion takes this path; progress never reaches it (see the factory).
    if (client.deliverNotice) {
      await client.deliverNotice({ chatId: target.chatId, text: target.text });
      return;
    }
    throw new Error(`channel '${target.channel}' has no job-update path`);
  };

  return (job) => {
    // Decided once per job, not once per update: a chat whose channel has no
    // delivery client (unknown channel id, or a channel that is off) gets no sink
    // at all, so the plane logs one debug line instead of one warning per push.
    const client = registry.get(job.channel);
    if (!client) {
      logger.debug(
        { jobId: job.jobId, channel: job.channel },
        '[bots] no delivery client for this channel — job updates disabled',
      );
      return undefined;
    }
    // Only a client that renders the task view keeps the 3 s stream: on a
    // text-only chat it is a log tail, and §18 replaces it with start/milestone/result.
    const hasTaskView = client.taskView === true;

    let pending: Promise<void> = Promise.resolve();
    /** Passive sends this job has spent on QQ's five-message window (§8). */
    let passiveSent = 0;
    /** The IM start line went out; the next progress update may be a milestone. */
    let startSent = false;
    /** Milestones this job has sent (§18 caps them at three). */
    let milestonesSent = 0;
    /** When the last milestone's stage ended; the three-minute gap is measured from it. */
    let lastMilestoneEndedAt: number | undefined;
    /** Newest closed stage already examined, so a short one is not revisited. */
    let lastConsideredStageStartedAt: number | undefined;

    return (update) => {
      const phase = update.phase === 'finished' ? 'final' : 'progress';
      const text = formatJobUpdateText({
        jobId: job.jobId,
        phase,
        line: update.line,
        elapsedMs: update.elapsedMs,
        ...(update.status ? { status: update.status } : {}),
        ...(update.exitCode !== undefined ? { exitCode: update.exitCode } : {}),
      });
      // The structured half: the task's identity from the dispatch context, the
      // live numbers from this update. Optional fields stay absent rather than
      // `undefined`, so the WS frame is exactly the contract.
      const task: JobUpdateTaskView = {
        title: job.title,
        rootJobId: job.rootJobId,
        round: job.round,
        elapsedMs: update.elapsedMs,
        ...(update.budgetMs !== undefined ? { budgetMs: update.budgetMs } : {}),
        stage: update.stage ?? null,
        stageHistory: update.stageHistory ?? [],
        ...(update.status ? { status: update.status } : {}),
        ...(update.silenceMs !== undefined ? { silenceMs: update.silenceMs } : {}),
        ...(update.outputChars !== undefined ? { outputChars: update.outputChars } : {}),
        ...(update.exitCode !== undefined ? { exitCode: update.exitCode } : {}),
      };
      pending = pending
        .then(async () => {
          const mode = decideJobUpdateMode({
            channel: job.channel,
            phase,
            triggerMsgId: job.triggerMsg,
            startedAt: job.startedAt,
          });
          // Spend four of the window's five messages on progress and keep the last
          // one for the summary: a job that used them all would have its completion
          // rejected while its progress got through, which is the opposite of
          // "summarise once" (§8).
          if (
            mode === 'passive' &&
            phase === 'progress' &&
            passiveSent >= PASSIVE_PROGRESS_MAX_MESSAGES
          ) {
            logger.debug(
              { jobId: job.jobId, passiveSent },
              '[bots] passive window has room for the completion only — progress skipped',
            );
            return;
          }

          const sendText = async (body: string): Promise<boolean> =>
            deliverJobUpdate(
              { logger, send },
              {
                channel: job.channel,
                chatId: job.chatId,
                jobId: job.jobId,
                phase,
                text: body,
                triggerMsgId: job.triggerMsg,
                startedAt: job.startedAt,
                task,
              },
            );

          // The WebUI (a taskView client) is unchanged: every throttled update.
          if (hasTaskView) {
            const delivered = await sendText(text);
            if (delivered && mode === 'passive') passiveSent += 1;
            if (phase === 'final') onFinished?.(job.jobId);
            return;
          }

          if (phase === 'progress') {
            // A closed window has nothing to say; a start line is never pushed.
            if (mode === 'skip') return;
            if (!startSent) {
              if (await sendText(formatJobStartText({ jobId: job.jobId, title: job.title }))) {
                startSent = true;
                if (mode === 'passive') passiveSent += 1;
              }
              return;
            }
            // Milestones live inside the passive window only (§18): an active
            // push would spend quota on a line nobody asked for.
            if (mode !== 'passive') return;
            const selection = selectMilestone({
              stageHistory: update.stageHistory ?? [],
              lastConsideredStageStartedAt,
              milestonesSent,
              lastMilestoneEndedAt,
            });
            if (selection.consideredStageStartedAt !== undefined) {
              lastConsideredStageStartedAt = selection.consideredStageStartedAt;
            }
            if (!selection.milestone) return;
            const sent = await sendText(
              formatJobMilestoneText({
                stage: selection.milestone.stage,
                elapsedMs: selection.milestone.endedAt - job.startedAt,
              }),
            );
            if (sent) {
              milestonesSent += 1;
              lastMilestoneEndedAt = selection.milestone.endedAt;
              passiveSent += 1;
            }
            return;
          }

          // Final. A channel with no proactive push has nowhere to send it: the
          // queue hands it to the chat's next inbound message instead of losing it.
          const resultText = formatJobResultText({
            jobId: job.jobId,
            markdown: channelCapability(job.channel).rendersMarkdown === true,
            line: update.line,
            elapsedMs: update.elapsedMs,
            ...(update.status ? { status: update.status } : {}),
            ...(update.exitCode !== undefined ? { exitCode: update.exitCode } : {}),
          });
          const queueResult = (): void =>
            enqueue?.({
              jobId: job.jobId,
              channel: job.channel,
              chatId: job.chatId,
              sessionId: job.sessionId,
              text: resultText,
            });
          // Always attempt first, even on a channel with no proactive push:
          // WeChat cannot start a message, but it can still answer while the
          // context token of the user's last message lives, and only the channel
          // knows that. A failed send is what queues the result (§18) - a
          // pre-emptive queue would hold a result the chat could have read now
          // and hand it over later, next to an unrelated new instruction.
          const delivered = await sendText(resultText);
          if (!delivered) queueResult();
          else if (mode === 'passive') passiveSent += 1;
          // The human has been told (or the result is safely queued); the
          // conversation can now answer for itself. Fire-and-forget: a wake runs a
          // whole turn and must not hold the job's sink open.
          onFinished?.(job.jobId);
        })
        .catch((err: unknown) => {
          logger.debug({ err, jobId: job.jobId }, '[bots] job update failed — chain continues');
        });
      return pending;
    };
  };
}
