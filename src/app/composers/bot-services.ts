/**
 * Compose the bot layer's foundation (MyDocs/BOT_FEATURE_PLAN.md §17.1).
 *
 * One function owns the switch, so no caller has to remember the rule: `bots:`
 * absent or `bots.enabled: false` returns `undefined` and nothing is built. The
 * repositories prepare their statements per call, so the disabled path does not
 * so much as open the tables the plan promises stay untouched.
 *
 * This file is the seam the orchestration lane mounts (`BotRouter`,
 * `WorkerPlane`); it deliberately contains no behaviour of its own — see §17.4,
 * where the executor and channel lanes own everything above the repositories.
 */

import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { AppConfig } from '../types.js';
import { BotRepository } from '../../memory/repositories/bot-repository.js';
import { WorkerRepository } from '../../memory/repositories/worker-repository.js';
import { WorkerJobRepository } from '../../memory/repositories/worker-job-repository.js';

export interface BotServices {
  botRepository: BotRepository;
  workerRepository: WorkerRepository;
  workerJobRepository: WorkerJobRepository;
}

export interface BotServicesInput {
  config: AppConfig;
  db: Database.Database;
  logger: Logger;
}

/**
 * The bot layer's repositories, or `undefined` while the layer is off.
 *
 * `undefined` rather than an empty object on purpose: a caller holding a
 * repository would also be able to reach the tables, and the inert requirement is
 * about what is *reachable*, not about what is allocated.
 */
export function createBotServices(input: BotServicesInput): BotServices | undefined {
  const bots = input.config.bots;
  if (!bots?.enabled) return undefined;

  input.logger.info(
    { bots: bots.items.length, workers: input.config.workers?.length ?? 0 },
    '[bots] layer enabled',
  );

  return {
    botRepository: new BotRepository(input.db),
    workerRepository: new WorkerRepository(input.db),
    workerJobRepository: new WorkerJobRepository(input.db),
  };
}
