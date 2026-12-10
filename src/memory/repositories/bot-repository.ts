import type Database from 'better-sqlite3';
import { parseEpochMs } from '../../shared/timestamp.js';

/**
 * A row of `bots` (migration-v41, MyDocs/BOT_FEATURE_PLAN.md §5.2).
 *
 * The registry is a *materialised copy* of `bots.items[]` from `config.yaml`, not
 * a second source of truth: `config.yaml` decides who exists, and this table is
 * what the hot path reads (a message must not parse config to find its bot).
 */
export interface BotRow {
  id: string;
  name: string;
  /** `agents[]` entry id this bot inherits persona, model and tool profile from. */
  agent_id: string;
  persona_append: string;
  memory_scope: string;
  /** JSON of the bot's `policy:` block; parsed by the layer that owns the shape. */
  policy_json: string;
  /** Epoch ms, read through `parseEpochMs`. */
  created_at: number;
}

/**
 * Who wrote a binding (migration-v42).
 *
 * `'config'` rows are a materialised copy of `bots.items[].channels` and are
 * reclaimed when the file stops listing them; `'user'` rows are a human claim
 * (§16.6, `POST /api/bots/:botId/bindings`) that no sync may delete.
 */
export type BotBindingSource = 'config' | 'user';

/** A row of `bot_bindings` — one chat answered by one bot. */
export interface BotBindingRow {
  channel: string;
  chat_id: string;
  bot_id: string;
  /** Who created the row; see {@link BotBindingSource}. */
  source: BotBindingSource;
  /** Epoch ms. */
  created_at: number;
}

export interface UpsertBotInput {
  id: string;
  name: string;
  agentId: string;
  personaAppend?: string;
  memoryScope: string;
  /** `JSON.stringify` of the bot's policy. Default: `'{}'` (the DDL default). */
  policyJson?: string;
}

export interface BindBotInput {
  channel: string;
  chatId: string;
  botId: string;
  /** Default `'user'`: a write nobody declared comes from a human, not the config. */
  source?: BotBindingSource;
}

/** A binding's primary key, as the reconciler compares it. */
export interface BindBotKey {
  channel: string;
  chatId: string;
}

function toBotRow(raw: Record<string, unknown>): BotRow {
  return {
    id: raw.id as string,
    name: raw.name as string,
    agent_id: raw.agent_id as string,
    persona_append: (raw.persona_append as string | null) ?? '',
    memory_scope: raw.memory_scope as string,
    policy_json: (raw.policy_json as string | null) ?? '{}',
    created_at: parseEpochMs(raw.created_at),
  };
}

function toBindingRow(raw: Record<string, unknown>): BotBindingRow {
  return {
    channel: raw.channel as string,
    chat_id: raw.chat_id as string,
    bot_id: raw.bot_id as string,
    // A database whose v42 has not run reads as a human claim. That is the side
    // that is never deleted by a sync, which is the only safe way to be wrong.
    source: raw.source === 'config' ? 'config' : 'user',
    created_at: parseEpochMs(raw.created_at),
  };
}

/** Composite-key spelling for the (channel, chat_id) primary key, for set lookups. */
function bindingKey(channel: string, chatId: string): string {
  return `${channel}\u0000${chatId}`;
}

/**
 * The bot registry and its chat bindings.
 *
 * The binding lookup is the whole point of the layer: `(channel, chat_id)` was
 * previously not stored anywhere, so every message went to the default agent.
 * `findBinding` is an exact primary-key hit — the router runs it once per
 * incoming message, and a miss is what keeps the single-agent path unchanged.
 */
export class BotRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  /** Insert or update one bot, keeping the original `created_at`. */
  upsert(input: UpsertBotInput): void {
    this.db
      .prepare(
        `INSERT INTO bots (id, name, agent_id, persona_append, memory_scope, policy_json, created_at)
         VALUES (@id, @name, @agent_id, @persona_append, @memory_scope, @policy_json, @created_at)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           agent_id = excluded.agent_id,
           persona_append = excluded.persona_append,
           memory_scope = excluded.memory_scope,
           policy_json = excluded.policy_json`,
      )
      .run({
        id: input.id,
        name: input.name,
        agent_id: input.agentId,
        persona_append: input.personaAppend ?? '',
        memory_scope: input.memoryScope,
        policy_json: input.policyJson ?? '{}',
        created_at: Date.now(),
      });
  }

  findById(id: string): BotRow | undefined {
    const row = this.db.prepare('SELECT * FROM bots WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    return row ? toBotRow(row) : undefined;
  }

  list(): BotRow[] {
    const rows = this.db.prepare('SELECT * FROM bots ORDER BY id').all() as Array<
      Record<string, unknown>
    >;
    return rows.map(toBotRow);
  }

  /**
   * Bind a chat to a bot. Rebinding is an update rather than an error: the WebUI's
   * "claim this chat" flow (§16.6) has to be able to move one, and a config entry
   * has to be able to re-assert its own row.
   *
   * The conflict clause rewrites `source` too, because the last writer decides who
   * owns the row: a config entry for a chat a human had claimed makes it a config
   * binding (and so reclaimable), and a human claiming a chat the config lists
   * makes it theirs (and so permanent until they unlink it).
   */
  bind(input: BindBotInput): void {
    this.db
      .prepare(
        `INSERT INTO bot_bindings (channel, chat_id, bot_id, source, created_at)
         VALUES (@channel, @chat_id, @bot_id, @source, @created_at)
         ON CONFLICT(channel, chat_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           source = excluded.source`,
      )
      .run({
        channel: input.channel,
        chat_id: input.chatId,
        bot_id: input.botId,
        source: input.source ?? 'user',
        created_at: Date.now(),
      });
  }

  /**
   * Delete this bot's `source = 'config'` bindings that `keep` no longer lists —
   * the reclaiming half of the config sync (§5.1).
   *
   * Only config rows are considered, so a chat a human claimed (§16.6) survives
   * every reload and every restart even when `bots.items[].channels` never listed
   * it. `keep: []` clears the bot's config bindings, which is what an entry with
   * an empty `channels:` list means.
   */
  removeStaleConfigBindings(botId: string, keep: readonly BindBotKey[]): number {
    const listed = new Set(keep.map((binding) => bindingKey(binding.channel, binding.chatId)));
    const stale = this.listBindings(botId).filter(
      (row) => row.source === 'config' && !listed.has(bindingKey(row.channel, row.chat_id)),
    );
    if (stale.length === 0) return 0;

    const remove = this.db.prepare('DELETE FROM bot_bindings WHERE channel = ? AND chat_id = ?');
    // One statement per row, one transaction for the set: a half-applied reconcile
    // would leave the routing table disagreeing with the config it was built from.
    return this.db.transaction(() => {
      let removed = 0;
      for (const row of stale) removed += remove.run(row.channel, row.chat_id).changes;
      return removed;
    })();
  }

  /** The router's one lookup: which bot answers this chat, if any. */
  findBinding(channel: string, chatId: string): BotBindingRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM bot_bindings WHERE channel = ? AND chat_id = ?')
      .get(channel, chatId) as Record<string, unknown> | undefined;
    return row ? toBindingRow(row) : undefined;
  }

  listBindings(botId: string): BotBindingRow[] {
    const rows = this.db
      .prepare('SELECT * FROM bot_bindings WHERE bot_id = ? ORDER BY channel, chat_id')
      .all(botId) as Array<Record<string, unknown>>;
    return rows.map(toBindingRow);
  }

  /**
   * Every binding in the deployment, grouped by bot then channel — the settings
   * table's one read (§16.6 ②).
   *
   * Not per bot: the point of that table is "which chat talks to whom", and a
   * chat claimed by the wrong bot is only visible when both sides are on screen.
   */
  listAllBindings(): BotBindingRow[] {
    const rows = this.db
      .prepare('SELECT * FROM bot_bindings ORDER BY bot_id, channel, chat_id')
      .all() as Array<Record<string, unknown>>;
    return rows.map(toBindingRow);
  }

  /**
   * Drop one binding (the settings table's unlink action, §16.6).
   *
   * Returns whether a row was removed. A binding `config.yaml` lists comes back
   * at the next boot (§5.1 re-applies `bots.items[].channels`), which the route
   * reports as `fromConfig` so the UI can say so instead of pretending the unlink
   * sticks. Deleting a config row here does not change its provenance: the row is
   * gone and the next sync re-inserts it as `'config'` from the file.
   */
  unbind(channel: string, chatId: string): boolean {
    return (
      this.db
        .prepare('DELETE FROM bot_bindings WHERE channel = ? AND chat_id = ?')
        .run(channel, chatId).changes > 0
    );
  }

  /**
   * Drop a bot the config no longer lists (§5.1's materialised copy).
   *
   * Removing the row is what stops routing: `BotRouter` resolves a binding to a
   * bot row and reports a dangling one as a miss. Its `bot_bindings` rows go with
   * it through the schema's `ON DELETE CASCADE` — a chat cannot stay bound to a
   * bot that no longer exists — so re-adding the id re-applies whatever
   * `config.yaml` lists for it, not the claims it had before.
   */
  remove(id: string): boolean {
    return this.db.prepare('DELETE FROM bots WHERE id = ?').run(id).changes > 0;
  }
}
