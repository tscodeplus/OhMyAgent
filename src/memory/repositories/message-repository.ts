import type Database from 'better-sqlite3';
import { deleteMessageFts, deleteSessionMessageFts, syncMessageJiebaFts } from '../fts.js';

export interface Message {
  id: string;
  session_id: string;
  role: string;
  content: string;
  tool_call_id: string | null;
  created_at: string;
  metadata: string | null;
}

export interface CreateMessageInput {
  id: string;
  session_id: string;
  role: string;
  content: string;
  tool_call_id?: string | null;
  metadata?: string | null;
  /** Override created_at (defaults to Date.now()). Use agent message timestamp for correct ordering. */
  created_at?: number;
}

export interface UpdateMessageInput {
  role?: string;
  content?: string;
  tool_call_id?: string | null;
  metadata?: string | null;
}

export class MessageRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  create(input: CreateMessageInput): Message {
    const stmt = this.db.prepare(`
      INSERT INTO messages (id, session_id, role, content, tool_call_id, metadata, created_at)
      VALUES (@id, @session_id, @role, @content, @tool_call_id, @metadata, @created_at)
    `);
    stmt.run({
      id: input.id,
      session_id: input.session_id,
      role: input.role,
      content: input.content,
      tool_call_id: input.tool_call_id ?? null,
      metadata: input.metadata ?? null,
      created_at: input.created_at ?? Date.now(),
    });
    const created = this.findById(input.id)!;
    // Keep messages_fts_jieba in step with the row: both unified-search lanes
    // read it, and the index used to be written only once (migration-v10
    // backfill), so every later message was invisible to search.
    syncMessageJiebaFts(this.db, 'insert', created);
    return created;
  }

  /**
   * Insert-or-replace one row and re-index it. The WebUI's synthetic cards
   * (`approval-*`, `question-*`) are re-sent after an agent restart with the
   * same id, so they need replace semantics — and they still must not skip the
   * FTS hook, which is what happened while they wrote raw SQL.
   */
  upsert(input: CreateMessageInput): Message {
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO messages (id, session_id, role, content, tool_call_id, metadata, created_at)
        VALUES (@id, @session_id, @role, @content, @tool_call_id, @metadata, @created_at)
      `,
      )
      .run({
        id: input.id,
        session_id: input.session_id,
        role: input.role,
        content: input.content,
        tool_call_id: input.tool_call_id ?? null,
        metadata: input.metadata ?? null,
        created_at: input.created_at ?? Date.now(),
      });
    const saved = this.findById(input.id)!;
    syncMessageJiebaFts(this.db, 'insert', saved);
    return saved;
  }

  findById(id: string): Message | undefined {
    const stmt = this.db.prepare('SELECT * FROM messages WHERE id = ?');
    const row = stmt.get(id) as Message | undefined;
    return row ?? undefined;
  }

  findBySessionId(sessionId: string, limit: number = 50, offset: number = 0): Message[] {
    const stmt = this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?',
    );
    return stmt.all(sessionId, limit, offset) as Message[];
  }

  findBySessionIdDesc(sessionId: string, limit: number = 50, offset: number = 0): Message[] {
    const stmt = this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
    );
    return stmt.all(sessionId, limit, offset) as Message[];
  }

  /**
   * Rows written after `sinceMs`, oldest first — the part of a session that a
   * stored compression summary cannot already speak for.
   *
   * `created_at` is TEXT holding epoch millis (see src/shared/timestamp.ts), so
   * the comparison has to be numeric: a string compare would order `"9"` above
   * `"1000"`.
   */
  findBySessionIdSince(sessionId: string, sinceMs: number, limit: number = 50): Message[] {
    const stmt = this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? AND CAST(created_at AS INTEGER) > ? ' +
        'ORDER BY created_at ASC LIMIT ?',
    );
    return stmt.all(sessionId, sinceMs, limit) as Message[];
  }

  countBySession(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?')
      .get(sessionId) as { c: number };
    return row?.c ?? 0;
  }

  /**
   * `created_at` of the interactive cards written after `sinceMs`, oldest first.
   *
   * Approval and ask_user_question cards are chat rows of their own (ids
   * `approval-*` / `question-*`), stamped when they appeared. The persister
   * reads them back to find the pause points inside a turn it is about to write
   * as one pass: an assistant group spanning a card timestamp would otherwise
   * be stamped at its LAST message and land BELOW the card, dragging the text
   * that preceded the pause down with it.
   */
  findCardCreatedAts(sessionId: string, sinceMs: number = 0): number[] {
    const rows = this.db
      .prepare(
        'SELECT CAST(created_at AS INTEGER) AS ts FROM messages ' +
          "WHERE session_id = ? AND (id LIKE 'approval-%' OR id LIKE 'question-%') " +
          'AND CAST(created_at AS INTEGER) > ? ORDER BY ts ASC',
      )
      .all(sessionId, sinceMs) as Array<{ ts: number | null }>;
    return rows.map((r) => Number(r.ts) || 0).filter((ts) => ts > 0);
  }

  update(id: string, input: UpdateMessageInput): Message | undefined {
    const fields: string[] = [];
    const values: Record<string, unknown> = { id };

    if (input.role !== undefined) {
      fields.push('role = @role');
      values.role = input.role;
    }
    if (input.content !== undefined) {
      fields.push('content = @content');
      values.content = input.content;
    }
    if (input.tool_call_id !== undefined) {
      fields.push('tool_call_id = @tool_call_id');
      values.tool_call_id = input.tool_call_id;
    }
    if (input.metadata !== undefined) {
      fields.push('metadata = @metadata');
      values.metadata = input.metadata;
    }

    if (fields.length === 0) {
      return this.findById(id);
    }

    const sql = `UPDATE messages SET ${fields.join(', ')} WHERE id = @id`;
    this.db.prepare(sql).run(values);
    const updated = this.findById(id);
    if (updated && (input.content !== undefined || input.role !== undefined)) {
      syncMessageJiebaFts(this.db, 'update', updated);
    }
    return updated;
  }

  delete(id: string): boolean {
    const stmt = this.db.prepare('DELETE FROM messages WHERE id = ?');
    const result = stmt.run(id);
    if (result.changes > 0) deleteMessageFts(this.db, id);
    return result.changes > 0;
  }

  deleteBySessionId(sessionId: string): number {
    const stmt = this.db.prepare('DELETE FROM messages WHERE session_id = ?');
    const result = stmt.run(sessionId);
    if (result.changes > 0) deleteSessionMessageFts(this.db, sessionId);
    return result.changes;
  }

  countBySessionId(sessionId: string): number {
    const stmt = this.db.prepare('SELECT COUNT(*) as count FROM messages WHERE session_id = ?');
    const row = stmt.get(sessionId) as { count: number };
    return row.count;
  }
}
