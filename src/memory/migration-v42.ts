/**
 * Migration v42: `bot_bindings.source` — who created a binding, so a config sync
 * can reclaim exactly what it created.
 *
 * v41 made `bot_bindings` the identity half of the bot layer, and `syncRegistry`
 * populated it from `bots.items[].channels` on every boot — but only in one
 * direction. A bot removed from `config.yaml` was deleted, while a *chat* removed
 * from a bot's `channels:` list kept its row: the row is what the router resolves,
 * so the chat kept answering as that bot after a restart, and the only thing that
 * changed was `/api/bots/bindings`, which recomputed `fromConfig` from the file at
 * read time and so reported `false` for a row config had created and never
 * released — the UI contradicted the routing it was describing.
 *
 * The missing fact is provenance. A row now records whether `config.yaml` wrote it
 * (`'config'`) or a human claimed that chat through the WebUI inbox (§16.6,
 * `POST /api/bots/:botId/bindings` → `'user'`). A config sync may therefore delete
 * its own rows and nothing else, which is what makes both halves of §5.1 true at
 * once: "removed from the config" sticks across every restart, and a claimed chat
 * survives a reload that does not list it.
 *
 * **The default is `'user'` on purpose.** Every row that exists when this
 * migration runs was written before the column existed, so nobody knows who wrote
 * it — and the first sync after the upgrade must not reclaim (delete) a chat the
 * operator had claimed by hand. `'user'` means "not ours to reclaim": an upgrade
 * can only ever remove rows this release wrote itself. The alternative default,
 * `'config'`, would silently unbind every chat claimed before the upgrade.
 *
 * The `CHECK (source IN ('config','user'))` is the DDL half of a two-value union
 * the repository also owns: a third spelling would be a row that no reconciler
 * recognises and that therefore never goes away.
 *
 * Runs AFTER v41 — that migration is the only place `bot_bindings` is created —
 * and after `applySchema`, like every other bot-layer migration. Idempotent: the
 * ALTER is guarded on `table_info`, so a replay changes nothing, and a database
 * whose v41 failed (the table is missing) is left alone rather than failing boot a
 * second time for the same reason.
 */

import type Database from 'better-sqlite3';

export interface V42MigrationResult {
  /** Columns this run added (`[]` when the table or the column already existed). */
  added: string[];
}

const TABLE = 'bot_bindings';
const COLUMN = 'source';

export function migrateV42(db: Database.Database): V42MigrationResult {
  const added: string[] = [];

  const cols = db.pragma(`table_info(${TABLE})`) as Array<{ name: string }>;
  // No table: v41 logged why and the layer cannot route anyway — there is nothing
  // to alter, and a failure here would only report the same cause twice.
  if (cols.length === 0) return { added };
  if (cols.some((col) => col.name === COLUMN)) return { added };

  db.exec(
    `ALTER TABLE ${TABLE} ADD COLUMN ${COLUMN} TEXT NOT NULL DEFAULT 'user' ` +
      `CHECK (${COLUMN} IN ('config', 'user'))`,
  );
  added.push(COLUMN);
  return { added };
}
