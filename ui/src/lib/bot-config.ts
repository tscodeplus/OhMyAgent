/**
 * Whether the bot layer has everything it needs to be turned on: at least one
 * Worker, one Bot, and one entry binding. Bindings live either in `config.yaml`
 * (`bots.items[].channels`) or in the runtime table (claimed chats), so the
 * caller passes the count it loaded when the layer is on.
 */

import type { BotConfigPayload } from '../types/bots';

export function isBotConfigComplete(
  config: Pick<BotConfigPayload, 'bots' | 'workers'> | null,
  bindingCount = 0,
): boolean {
  if (!config) return false;
  const hasWorkers = config.workers.length > 0;
  const hasBots = config.bots.length > 0;
  const hasBindings = bindingCount > 0 || config.bots.some((bot) => bot.channels.length > 0);
  return hasWorkers && hasBots && hasBindings;
}
