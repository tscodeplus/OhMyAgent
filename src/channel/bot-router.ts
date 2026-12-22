/**
 * BotRouter — which bot answers this chat? (MyDocs/BOT_FEATURE_PLAN.md §3.2, §4, §17.2)
 *
 * One lookup, `(channel, chat_id) → bot`, against `bot_bindings`. That pair was
 * previously stored nowhere, so every message went to the default single agent;
 * this is the only place that decides otherwise.
 *
 * Two properties matter more than the lookup itself:
 *
 *  - **A miss is the pre-feature path.** No binding, no bot → `undefined`, and
 *    every caller keeps behaving exactly as it did before `bots:` existed (§9.1).
 *  - **It never throws.** The layer is experimental, and §17.2 makes it a hard
 *    rule that it cannot break the main chat path: a database error is logged and
 *    reported as a miss, so the worst case of a broken bot table is that the
 *    normal single-agent path answers.
 *
 * The registry is a *materialised copy* of `config.yaml` (see `bot-repository`),
 * so this file reads rows and never parses config: a message must not pay for a
 * YAML parse to find out whose chat it is.
 */

import type { Logger } from 'pino';
import type { BotRepository, BotRow } from '../memory/repositories/bot-repository.js';
import { baseChannel } from './channel-accounts.js';

/**
 * The chat id that matches every chat on a channel (§9.2).
 *
 * `webui: *` is the case the plan names — the operator's own browser has no
 * stable chat id — and the WebUI settings can also write it for an IM channel
 * ("this QQ bot is the 运维 bot": every chat on that channel routes here unless
 * an exact chat binding says otherwise). The binding table is keyed by the
 * exact pair, so the wildcard is resolved here as a second lookup rather than
 * in SQL.
 */
export const ANY_CHAT = '*';

/** A bot as every consumer of this layer needs it: camelCase, no row plumbing. */
export interface ResolvedBot {
  id: string;
  name: string;
  /** `agents:` entry id the bot inherits persona, model and tool profile from (§5.1). */
  agentId: string;
  /** Appended to the agent's system prompt tail; never replaces it. */
  personaAppend: string;
  /** Memory scope the bot reads and writes, e.g. `bot:dev`. */
  memoryScope: string;
  /** JSON of the bot's `policy:` block — read by the plane that owns the shape. */
  policyJson: string;
}

/**
 * What the agent assembly needs from this layer.
 *
 * Structural on purpose: the factory takes a resolver, so a test can assert the
 * no-bot path without a database, and `src/agent/*` never depends on the class.
 */
export interface BotResolver {
  resolve(channel: string | undefined, chatId: string | undefined): ResolvedBot | undefined;
}

function toResolvedBot(row: BotRow): ResolvedBot {
  return {
    id: row.id,
    name: row.name,
    agentId: row.agent_id,
    personaAppend: row.persona_append,
    memoryScope: row.memory_scope,
    policyJson: row.policy_json,
  };
}

export interface BotRouterOptions {
  botRepository: BotRepository;
  logger: Logger;
}

/**
 * Split a bot's `memory_scope` into the retriever's two access fields.
 *
 * The config spells it as one string (`bot:dev`) because that is how a human
 * reads a scope, while `memories` stores a `(scope, scope_key)` pair. Only the
 * first `:` separates them, so a key may itself contain one; a scope with no
 * key is a plain scope filter.
 */
export function resolveBotMemoryScope(memoryScope: string): {
  scope: string;
  scopeKey?: string;
} {
  const separator = memoryScope.indexOf(':');
  if (separator <= 0) return { scope: memoryScope };
  return { scope: memoryScope.slice(0, separator), scopeKey: memoryScope.slice(separator + 1) };
}

export class BotRouter implements BotResolver {
  private readonly botRepository: BotRepository;
  private readonly logger: Logger;

  constructor(options: BotRouterOptions) {
    this.botRepository = options.botRepository;
    this.logger = options.logger;
  }

  /**
   * The bot bound to this chat, or `undefined` when the normal path should run.
   *
   * An exact `(channel, chatId)` row wins; otherwise the channel's `*` row is
   * consulted. For an account-scoped key (`telegram:<id>`) the same lookup runs
   * against the account key first, then against the base channel type. A binding
   * whose bot row is missing (a config edit removed the bot between boots) is a
   * miss with a warning, not an exception.
   */
  resolve(channel: string | undefined, chatId: string | undefined): ResolvedBot | undefined {
    if (!channel || !chatId) return undefined;
    try {
      // Account-scoped channels try the account key first, then the base channel
      // (legacy bindings on `telegram` / `feishu` apply to every account of
      // that type; an account-scoped binding overrides them). Within each level
      // an exact chat binding wins over the channel wildcard.
      const base = baseChannel(channel);
      const candidates = channel.includes(':') && base !== channel ? [channel, base] : [channel];
      for (const candidate of candidates) {
        const wildcard =
          chatId !== ANY_CHAT ? this.botRepository.findBinding(candidate, ANY_CHAT) : undefined;
        const binding = this.botRepository.findBinding(candidate, chatId) ?? wildcard;
        if (!binding) continue;

        const bot = this.botRepository.findById(binding.bot_id);
        if (!bot) {
          this.logger.warn(
            { channel: candidate, chatId, botId: binding.bot_id },
            '[bots] binding points at a missing bot — using the default agent',
          );
          return undefined;
        }
        return toResolvedBot(bot);
      }
      return undefined;
    } catch (err) {
      this.logger.warn(
        { err, channel, chatId },
        '[bots] binding lookup failed — using the default agent',
      );
      return undefined;
    }
  }

  /** Every bot the config declares, ordered by id — the `/bot list` view. */
  list(): ResolvedBot[] {
    try {
      return this.botRepository.list().map(toResolvedBot);
    } catch (err) {
      this.logger.warn({ err }, '[bots] bot list unavailable');
      return [];
    }
  }

  /**
   * Bind this chat to `botId` (`/bot switch`, and the WebUI's "claim this chat"
   * flow later). An unknown id is refused rather than written: a binding that
   * cannot resolve would silently drop the chat onto the default agent.
   */
  bind(channel: string, chatId: string, botId: string): ResolvedBot | undefined {
    try {
      const bot = this.botRepository.findById(botId);
      if (!bot) return undefined;
      this.botRepository.bind({ channel, chatId, botId });
      return toResolvedBot(bot);
    } catch (err) {
      this.logger.warn({ err, channel, chatId, botId }, '[bots] binding this chat failed');
      return undefined;
    }
  }
}
