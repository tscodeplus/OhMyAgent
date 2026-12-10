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
 *      upserted so the hot path can read a table instead of parsing YAML. Rows
 *      the config no longer lists are deliberately *not* deleted — the plan keeps
 *      a chat claimed from the WebUI's inbox (§16.6) across restarts.
 *   2. **cross-reference validation**: a bot whose `agent:` id is not in
 *      `agents:` fails here, at boot, naming both ids. Discovering it at the
 *      first message would put a typo in front of a user instead of an operator.
 *   3. **the boot sweep** (§7.5): every `running`/`queued` row is a job whose
 *      process is gone — this process just started, so nothing owns them.
 *
 * The worker tools are built *here* and handed out per bot id, because they must
 * be bound to that bot's plane and identity. `src/tools/registry.ts` never learns
 * about `src/bots` (§17.2): the tools travel to the agent as the turn's extra
 * tools instead of being globally registered, which would have exposed
 * `worker_run` to every chat in the deployment.
 */

import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { AgentTool } from '../../pi-mono/agent/types.js';
import type { AppConfig, AppServices } from '../types.js';
import { createBotServices, type BotServices } from './bot-services.js';
import { BotRouter } from '../../channel/bot-router.js';
import { WorkerPlane } from '../../bots/worker-plane.js';
import type { WorkerJobRepository } from '../../memory/repositories/worker-job-repository.js';
import { AgentToolAdapterImpl } from '../../tools/platform/agent-tool-adapter.js';
import { createWorkerRunToolDefinition } from '../../tools/builtins/worker/run-definition.js';
import { createWorkerStatusToolDefinition } from '../../tools/builtins/worker/status-definition.js';
import { createWorkerOutputToolDefinition } from '../../tools/builtins/worker/output-definition.js';
import { createWorkerCancelToolDefinition } from '../../tools/builtins/worker/cancel-definition.js';
import type { ToolDefinition } from '../../tools/platform/tool-definition.js';

export interface BotRuntime {
  /** `(channel, chat_id) → bot`; the only thing `src/agent/*` ever touches. */
  router: BotRouter;
  /** The one dispatcher for this process. */
  plane: WorkerPlane;
  /** Job reads `/bot job` and `/bot kill --all` need. */
  workerJobRepository: WorkerJobRepository;
  /**
   * The bot's four dispatch tools (§5.3), converted once per bot id through the
   * same adapter the platform registry uses, so their schemas and policy hooks
   * are identical to every other v4 definition.
   */
  workerToolsFor(botId: string): AgentTool<any>[];
  /** Stop this process's jobs and report the rest as `orphaned` (§7.5). */
  shutdown(): Promise<void>;
}

export interface BotRuntimeInput {
  config: AppConfig;
  db: Database.Database;
  logger: Logger;
  /** Resolves a bot's `agent:` id — the boot-time cross-reference check. */
  resolveAgent: (agentId: string) => { id: string } | undefined;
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
export function createBotRuntime(input: BotRuntimeInput): BotRuntime | undefined {
  const { config, db, logger, resolveAgent, policyCenter, getServices } = input;
  const botServices: BotServices | undefined = createBotServices({ config, db, logger });
  if (!botServices) return undefined;

  syncRegistry(config, botServices, resolveAgent, logger);

  const router = new BotRouter({ botRepository: botServices.botRepository, logger });
  const plane = new WorkerPlane({
    config,
    logger,
    workerJobRepository: botServices.workerJobRepository,
  });

  const adapter = new AgentToolAdapterImpl({ policyCenter, getServices });
  const workerToolsByBot = new Map<string, AgentTool<any>[]>();
  const workerToolsFor = (botId: string): AgentTool<any>[] => {
    const cached = workerToolsByBot.get(botId);
    if (cached) return cached;
    const deps = { plane, botId };
    const definitions: ToolDefinition[] = [
      createWorkerRunToolDefinition(deps),
      createWorkerStatusToolDefinition(deps),
      createWorkerOutputToolDefinition(deps),
      createWorkerCancelToolDefinition(deps),
    ];
    const tools = definitions.map(
      (definition) => adapter.toAgentTool(definition) as AgentTool<any>,
    );
    workerToolsByBot.set(botId, tools);
    return tools;
  };

  // §7.5: rows left `running` by a previous process have no owner here.
  const orphaned = botServices.workerJobRepository.orphanLive();
  if (orphaned > 0) {
    logger.warn(
      { jobs: orphaned },
      '[bots] jobs left running by a previous process were marked orphaned',
    );
  }

  return {
    router,
    plane,
    workerJobRepository: botServices.workerJobRepository,
    workerToolsFor,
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
 * Upsert only: a binding the config does not list survives, because the WebUI's
 * "claim this chat" flow writes rows the file never mentions, and a restart must
 * not silently unbind them.
 */
function syncRegistry(
  config: AppConfig,
  botServices: BotServices,
  resolveAgent: BotRuntimeInput['resolveAgent'],
  logger: Logger,
): void {
  for (const worker of config.workers ?? []) {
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

  for (const bot of config.bots?.items ?? []) {
    // The cross-reference is a boot-time error, not a first-message surprise:
    // a bot whose persona source does not exist answers with the wrong agent.
    if (!resolveAgent(bot.agent)) {
      throw new Error(
        `bots.items[] entry '${bot.id}' references unknown agent '${bot.agent}' — ` +
          'add it to `agents:` or fix the id in config.yaml',
      );
    }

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
      });
    }
  }

  logger.info(
    {
      bots: config.bots?.items.length ?? 0,
      workers: config.workers?.length ?? 0,
    },
    '[bots] registry synced from config.yaml',
  );
}
