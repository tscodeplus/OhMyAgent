/**
 * Project Store — SQLite CRUD for projects table.
 */

import type Database from 'better-sqlite3';
import { generateId } from '../../shared/ids.js';
import { MemoryRepository } from '../../memory/repositories/memory-repository.js';
import { deleteSessionMessageFts } from '../../memory/fts.js';
import { voiceAudioHistory, type VoiceAudioCleaner } from '../../voice/audio-history.js';

export interface ProjectStoreDeps {
  /** Override archived-clip cleanup (tests); defaults to `voiceAudioHistory`. */
  audioHistory?: VoiceAudioCleaner;
}

export interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  agent_id: string;
  created_at: string;
  updated_at: string;
}

export interface CreateProjectInput {
  name: string;
  description?: string;
  agent_id: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  agent_id?: string;
}

export class ProjectStore {
  private db: Database.Database;
  private readonly audioHistory: VoiceAudioCleaner;
  private stmt_insert: Database.Statement;
  private stmt_getById: Database.Statement;
  private stmt_list: Database.Statement;
  private stmt_update: Database.Statement;
  private stmt_delete: Database.Statement;
  private stmt_countSessions: Database.Statement;

  constructor(db: Database.Database, deps: ProjectStoreDeps = {}) {
    this.db = db;
    this.audioHistory = deps.audioHistory ?? voiceAudioHistory;

    // Ensure table exists
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        agent_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (cast(strftime('%s','now') as integer) * 1000),
        updated_at TEXT NOT NULL DEFAULT (cast(strftime('%s','now') as integer) * 1000)
      )
    `);

    this.stmt_insert = db.prepare(`
      INSERT INTO projects (id, name, description, agent_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, cast(strftime('%s','now') as integer) * 1000, cast(strftime('%s','now') as integer) * 1000)
    `);

    this.stmt_getById = db.prepare('SELECT * FROM projects WHERE id = ?');
    this.stmt_list = db.prepare('SELECT * FROM projects ORDER BY name ASC');
    this.stmt_update = db.prepare(`
      UPDATE projects SET name = COALESCE(?, name), description = COALESCE(?, description),
        agent_id = COALESCE(?, agent_id), updated_at = cast(strftime('%s','now') as integer) * 1000
      WHERE id = ?
    `);
    this.stmt_delete = db.prepare('DELETE FROM projects WHERE id = ?');
    this.stmt_countSessions = db.prepare(
      'SELECT COUNT(*) as count FROM sessions WHERE project_id = ?',
    );
  }

  create(input: CreateProjectInput): ProjectRow {
    const id = generateId();
    this.stmt_insert.run(id, input.name, input.description || null, input.agent_id);
    return this.stmt_getById.get(id) as ProjectRow;
  }

  getById(id: string): ProjectRow | undefined {
    return this.stmt_getById.get(id) as ProjectRow | undefined;
  }

  list(): ProjectRow[] {
    return this.stmt_list.all() as ProjectRow[];
  }

  update(id: string, input: UpdateProjectInput): ProjectRow | undefined {
    this.stmt_update.run(input.name ?? null, input.description ?? null, input.agent_id ?? null, id);
    return this.getById(id);
  }

  delete(id: string): boolean {
    const result = this.stmt_delete.run(id);
    return result.changes > 0;
  }

  getSessionCount(projectId: string): number {
    const row = this.stmt_countSessions.get(projectId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /**
   * Cascade delete: remove sessions and memories, then the project.
   *
   * FK chain (mirrors session-routes): approval_decisions → approval_requests
   * (session_key), messages / episodes / tool_runs → sessions(id). Leaf tables
   * must be deleted before parents or FK checks reject the delete.
   */
  cascadeDelete(id: string): { deletedSessions: number; deletedMemories: number } {
    // 1. Find all session IDs for this project
    const sessions = this.db.prepare('SELECT id FROM sessions WHERE project_id = ?').all(id) as {
      id: string;
    }[];

    this.db.exec('PRAGMA foreign_keys = OFF');
    let deletedMemories = 0;
    const cascade = this.db.transaction(() => {
      for (const session of sessions) {
        const sid = session.id;
        // Leaf tables referencing sessions(id) directly
        this.db
          .prepare(
            'DELETE FROM approval_decisions WHERE request_id IN (SELECT id FROM approval_requests WHERE session_key = ?)',
          )
          .run(sid);
        this.db.prepare('DELETE FROM approval_requests WHERE session_key = ?').run(sid);
        this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(sid);
        // The FTS rows are not part of the FK cascade — without this they stay
        // behind pointing at deleted messages and would keep surfacing in
        // `session_search` as results that cannot be loaded.
        deleteSessionMessageFts(this.db, sid);
        this.db.prepare('DELETE FROM episodes WHERE session_id = ?').run(sid);
        this.db.prepare('DELETE FROM tool_runs WHERE session_id = ?').run(sid);
        // Session-level memories — via repository so derived stores
        // (terms/links/embeddings/FTS) are cleaned too.
        const memRepo = new MemoryRepository(this.db);
        deletedMemories += memRepo.deleteByScope('session', sid);
      }

      // 2. Delete project-level memories
      deletedMemories += new MemoryRepository(this.db).deleteByScope('project', id);

      // 3. Delete sessions
      const sessionResult = this.db.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);

      // 4. Delete project
      this.stmt_delete.run(id);

      return sessionResult.changes;
    });
    let deletedSessions = 0;
    try {
      deletedSessions = cascade();
    } finally {
      try {
        this.db.exec('PRAGMA foreign_keys = ON');
      } catch {
        /* the connection is closing; the pragma is per-connection anyway */
      }
    }
    // Archived voice clips are derived from the removed transcripts; delete
    // them after the transaction commits, for every session the project owned.
    for (const session of sessions) {
      this.audioHistory.deleteSession(session.id);
    }
    return {
      deletedSessions,
      deletedMemories,
    };
  }

  /**
   * Atomically ensure a default project exists. Uses a write transaction so
   * concurrent calls from multiple browser tabs cannot both see zero projects
   * and create duplicates.
   */
  ensureDefault(agentId: string, name?: string): { project: ProjectRow; created: boolean } {
    const fn = this.db.transaction(() => {
      const existing = this.stmt_list.all() as ProjectRow[];
      if (existing.length > 0) {
        return { project: existing[0], created: false };
      }
      const id = generateId();
      this.stmt_insert.run(id, name || 'Default Space', null, agentId);
      return { project: this.stmt_getById.get(id) as ProjectRow, created: true };
    });
    return fn();
  }
}
