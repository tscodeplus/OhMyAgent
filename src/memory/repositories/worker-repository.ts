import type Database from 'better-sqlite3';
import { parseEpochMs } from '../../shared/timestamp.js';

/**
 * `workers.status` — the health check's verdict (§7.5).
 *
 * `unknown` is the DDL default, because "never probed" and "probe failed" are
 * different answers: only `unreachable` justifies telling the user their jobs
 * cannot start.
 */
export type WorkerStatus = 'unknown' | 'ok' | 'unreachable';

/** A row of `workers` (migration-v41, MyDocs/BOT_FEATURE_PLAN.md §5.2). */
export interface WorkerRow {
  id: string;
  host: string;
  port: number;
  /** SSH login account (`workers[].user` in config.yaml). */
  ssh_user: string;
  /** Path of the private key (`workers[].key_path`). */
  key_ref: string;
  os: string;
  /** Harness ids this host can run, parsed from the JSON column. */
  harnesses: string[];
  status: WorkerStatus;
  /** Epoch ms of the last successful probe; NULL = never seen. */
  last_seen_at: number | null;
  created_at: number;
}

export interface UpsertWorkerInput {
  id: string;
  host: string;
  port: number;
  sshUser: string;
  keyRef: string;
  os: string;
  harnesses: string[];
}

function toWorkerRow(raw: Record<string, unknown>): WorkerRow {
  let harnesses: string[] = [];
  try {
    const parsed: unknown = raw.harnesses ? JSON.parse(raw.harnesses as string) : [];
    if (Array.isArray(parsed)) {
      harnesses = parsed.filter((entry): entry is string => typeof entry === 'string');
    }
  } catch {
    // A malformed harnesses column is unusable data; an empty list makes the
    // worker look unable to run anything instead of crashing the boot-time sync.
    harnesses = [];
  }
  return {
    id: raw.id as string,
    host: raw.host as string,
    port: Number(raw.port),
    ssh_user: raw.ssh_user as string,
    key_ref: raw.key_ref as string,
    os: raw.os as string,
    harnesses,
    status: (raw.status as WorkerStatus | null) ?? 'unknown',
    last_seen_at: raw.last_seen_at == null ? null : parseEpochMs(raw.last_seen_at),
    created_at: parseEpochMs(raw.created_at),
  };
}

/**
 * The remote-execution registry.
 *
 * Like `bots`, this is a materialised copy of `workers:` from config.yaml —
 * connection details come from the file, and the table exists so a job row can
 * name the host it ran on and so health survives a restart. `updateHealth` never
 * touches the config-derived columns: a failed probe must not rewrite the host
 * or key it failed to reach.
 */
export class WorkerRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  /** Insert or update one worker, keeping `status` / `last_seen_at` / `created_at`. */
  upsert(input: UpsertWorkerInput): void {
    this.db
      .prepare(
        `INSERT INTO workers
           (id, host, port, ssh_user, key_ref, os, harnesses, status, last_seen_at, created_at)
         VALUES (@id, @host, @port, @ssh_user, @key_ref, @os, @harnesses, 'unknown', NULL, @created_at)
         ON CONFLICT(id) DO UPDATE SET
           host = excluded.host,
           port = excluded.port,
           ssh_user = excluded.ssh_user,
           key_ref = excluded.key_ref,
           os = excluded.os,
           harnesses = excluded.harnesses`,
      )
      .run({
        id: input.id,
        host: input.host,
        port: input.port,
        ssh_user: input.sshUser,
        key_ref: input.keyRef,
        os: input.os,
        harnesses: JSON.stringify(input.harnesses),
        created_at: Date.now(),
      });
  }

  findById(id: string): WorkerRow | undefined {
    const row = this.db.prepare('SELECT * FROM workers WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    return row ? toWorkerRow(row) : undefined;
  }

  list(): WorkerRow[] {
    const rows = this.db.prepare('SELECT * FROM workers ORDER BY id').all() as Array<
      Record<string, unknown>
    >;
    return rows.map(toWorkerRow);
  }

  /**
   * Record a health probe. `ok` also stamps `last_seen_at`; `unreachable` leaves
   * the previous successful sighting in place, because "last worked at" is what
   * tells the user how long the host has been gone.
   */
  updateHealth(id: string, status: WorkerStatus, seenAt?: number): void {
    if (status === 'ok') {
      this.db
        .prepare('UPDATE workers SET status = ?, last_seen_at = ? WHERE id = ?')
        .run(status, seenAt ?? Date.now(), id);
      return;
    }
    this.db.prepare('UPDATE workers SET status = ? WHERE id = ?').run(status, id);
  }
}
