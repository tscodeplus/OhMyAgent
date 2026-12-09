/**
 * Memory & Persona API Routes
 *
 * Provides CRUD for memories and persona management.
 */

import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import type { AppServices } from '../types.js';
import { MemoryRepository } from '../../memory/repositories/memory-repository.js';
import { EmbeddingRepository } from '../../memory/repositories/embedding-repository.js';
import {
  MemoryTermRepository,
  extractMemoryTerms,
} from '../../memory/repositories/memory-term-repository.js';
import { MaintenanceRunRepository } from '../../memory/maintenance/maintenance-run-repository.js';
import { PersonaFeedback } from '../../memory/persona/feedback.js';
import { DEGRADATION_EVENT_SQL } from '../../memory/observability.js';
import { DREAMCYCLE_PHASE_NAMES } from '../../memory/dream-cycle.js';
import { assessDurability } from '../../memory/write/durability.js';
import type { UserPersona } from '../../memory/persona-model.js';
import { parseEpochMs } from '../../shared/timestamp.js';

/** DreamCycle phases — the same list the orchestrator executes. */
const DREAMCYCLE_PHASES = DREAMCYCLE_PHASE_NAMES;

const VALID_VISIBILITIES = new Set(['shared', 'private', 'agent']);

/**
 * The memory status vocabulary, in display order: `active` leads because the
 * default view is the living set, and the other two are what you go looking for.
 */
const VALID_STATUSES = ['active', 'superseded', 'deleted'] as const;

/** Unknown values sort after the known vocabulary rather than being hidden. */
function statusRank(status: string): number {
  const index = (VALID_STATUSES as readonly string[]).indexOf(status);
  return index === -1 ? VALID_STATUSES.length : index;
}

interface MemoryRouteConfig {
  db: Database.Database;
  services: AppServices;
  /**
   * Base directory for scene digest files (`scenes/<scope>_<start>_<end>.md`)
   * — mirrors SceneClusterer's baseDir (`memory.offloading.refDir || './data'`).
   * When set, GET /api/memory/:id resolves kind='scene' rows to their digest
   * Markdown instead of the raw relative path stored in `content`.
   */
  sceneBaseDir?: string;
}

/**
 * `memories` is the write target, but three derived stores read it back: the
 * jieba FTS index (synced inside MemoryRepository), `memory_terms` and
 * `vec_memory_embeddings` — the latter two have no FK cascade, so a raw
 * UPDATE/DELETE here would leave the edited memory matching its OLD text and a
 * deleted memory matchable at all.
 */
function reindexLexicalTerms(
  db: Database.Database,
  id: string,
  content: string,
  logger: AppServices['logger'],
): void {
  try {
    new MemoryTermRepository(db).replaceForMemory(id, extractMemoryTerms(content));
  } catch (err) {
    // Term reindex is an optimization; the row itself is already persisted.
    logger.debug({ err, memoryId: id }, 'memory term reindex failed');
  }
}

function dropEmbedding(db: Database.Database, id: string, logger: AppServices['logger']): void {
  try {
    new EmbeddingRepository(db).deleteByMemoryId(id);
  } catch (err) {
    // vec0 may be unavailable on this platform — nothing to invalidate.
    logger.debug({ err, memoryId: id }, 'embedding invalidation failed');
  }
}

/** Delete a memory row plus its derived stores (terms + embedding). */
function deleteMemoryWithDerivedStores(
  db: Database.Database,
  id: string,
  logger: AppServices['logger'],
): void {
  new MemoryRepository(db).delete(id);
  db.prepare('DELETE FROM memory_terms WHERE memory_id = ?').run(id);
  dropEmbedding(db, id, logger);
}

/**
 * `PUT /api/persona` is the `persona.manual_override` signal (plan §6 K4.2): the
 * edit records which fields changed and closes the preference memories that
 * carried the values it replaced. It *observes* the save, so a failure here
 * only logs — the persona row is already written and must stay saved.
 *
 * Both sides are `unknown` on purpose: the PUT body is unvalidated JSON and
 * `services.personaStore` is untyped, while the diff only reads the known field
 * paths, so this is the one seam where the cast belongs.
 */
function recordPersonaManualOverride(
  cfg: MemoryRouteConfig,
  before: unknown,
  after: unknown,
): void {
  try {
    new PersonaFeedback(cfg.db, new MemoryRepository(cfg.db), {
      logger: cfg.services.logger,
    }).recordManualOverride({
      before: (before ?? null) as UserPersona | null,
      after: after as UserPersona,
      source: 'webui',
    });
  } catch (err) {
    cfg.services.logger.warn({ err }, 'Failed to record persona.manual_override');
  }
}

/**
 * The one definition of "degradation event" for every counter below.
 *
 * The `memory.injection` family is a measurement, not a fault (plan §6 K0 item
 * 3): one `memory.injection` row per prompt build, and one
 * `memory.injection.referenced` row whenever a tool reads back an offered
 * memory. All three counters answer the same question — "what is degrading
 * right now?" —
 * and the panel renders them on one line, so they must agree on the answer; an
 * unfiltered one would report thousands of healthy rows while the others read
 * zero, which is how a panel gets ignored. The exclusion is a negative
 * predicate on purpose: a new failure event then counts by default instead of
 * disappearing from the panel until someone adds it to a list.
 * `MemoryHygiene.clean()` prunes the per-prompt rows after 30 days.
 */
// The predicate lives next to the event union (src/memory/observability.ts) so
// every degradation counter skips the informational `memory.injection` family.
const DEGRADATION_EVENT_FILTER = DEGRADATION_EVENT_SQL;

/**
 * How many times a memory must have been offered before "never used" means
 * anything. One offer that the model ignored is not evidence; three is the point
 * where an item that never gets credited stops looking like bad luck.
 */
const NEVER_REFERENCED_MIN_INJECTIONS = 3;

/** How far back the review queue reads injection evidence. */
const NEVER_REFERENCED_WINDOW_DAYS = 7;

/**
 * Per-memory injection counts over the recent window: offered vs. credited.
 *
 * Both events carry their memory ids in `details.memoryIds` — the table itself
 * has no memory column, because one row describes a whole prompt (plan §8 S6
 * note on why there is no `pending` column to fix this). `json_each` reads the
 * array without materialising the JSON in JS, and JSON1 is compiled into the
 * bundled SQLite (verified by `tests/app/memory-routes-review-queue.test.ts`).
 *
 * Bounded twice: only the last {@link NEVER_REFERENCED_WINDOW_DAYS} days, and
 * only the registered event names. `MemoryHygiene` prunes `memory.injection`
 * after its own retention, so the window can legitimately come back empty on a
 * quiet install — that is "no evidence", and the reason then never fires.
 */
function readInjectionUsage(
  db: Database.Database,
  logger: AppServices['logger'],
): Map<string, { injected: number; referenced: number }> {
  const usage = new Map<string, { injected: number; referenced: number }>();
  const hasTable = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'memory_observation_events'",
    )
    .get() as { present: number } | undefined;
  if (!hasTable) return usage;

  const cutoff = Date.now() - NEVER_REFERENCED_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  let rows: Array<{ event: string; memory_id: string; n: number }>;
  try {
    rows = db
      .prepare(
        `SELECT e.event AS event, j.value AS memory_id, COUNT(*) AS n
           FROM memory_observation_events e, json_each(e.details, '$.memoryIds') j
          WHERE e.event IN ('memory.injection', 'memory.injection.referenced')
            AND json_valid(e.details)
            AND CAST(e.created_at AS INTEGER) >= ?
          GROUP BY e.event, j.value
          LIMIT 5000`,
      )
      .all(cutoff) as Array<{ event: string; memory_id: string; n: number }>;
  } catch (err) {
    // A build without JSON1 would throw here; the queue then simply has no
    // outcome-based reason, which is exactly what it did before.
    logger.debug({ err }, 'injection usage query failed');
    return usage;
  }

  for (const row of rows) {
    const entry = usage.get(row.memory_id) ?? { injected: 0, referenced: 0 };
    if (row.event === 'memory.injection') entry.injected += row.n;
    else entry.referenced += row.n;
    usage.set(row.memory_id, entry);
  }
  return usage;
}

/**
 * Degradation events within the last 24h, counted straight from
 * memory_observation_events (epoch-ms digit-string timestamps). The
 * `memory.injection` family is excluded — see `DEGRADATION_EVENT_FILTER`.
 */
function recentObservabilityEvents(
  db: Database.Database,
  logger: AppServices['logger'],
): {
  windowHours: number;
  total: number;
  counts: Record<string, number>;
} {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const counts: Record<string, number> = {};
  let total = 0;
  try {
    const rows = db
      .prepare(
        `SELECT event, COUNT(*) AS n FROM memory_observation_events WHERE ${DEGRADATION_EVENT_FILTER} AND CAST(created_at AS INTEGER) >= ? GROUP BY event`,
      )
      .all(since) as Array<{ event: string; n: number | string }>;
    for (const row of rows) {
      counts[row.event] = Number(row.n);
      total += Number(row.n);
    }
  } catch (err) {
    // Table may not exist yet on fresh DBs — report an empty window.
    logger.debug({ err }, 'observability window query failed');
  }
  return { windowHours: 24, total, counts };
}

/**
 * All-time degradation counters from memory_observation_events. The
 * `memory.injection` family is excluded — see `DEGRADATION_EVENT_FILTER`.
 */
function allTimeObservabilityEvents(
  db: Database.Database,
  logger: AppServices['logger'],
): {
  total: number;
  counts: Record<string, number>;
} {
  const counts: Record<string, number> = {};
  let total = 0;
  try {
    const rows = db
      .prepare(
        `SELECT event, COUNT(*) AS n FROM memory_observation_events WHERE ${DEGRADATION_EVENT_FILTER} GROUP BY event`,
      )
      .all() as Array<{ event: string; n: number | string }>;
    for (const row of rows) {
      counts[row.event] = Number(row.n);
      total += Number(row.n);
    }
  } catch (err) {
    // Table may not exist yet on fresh DBs.
    logger.debug({ err }, 'observability all-time query failed');
  }
  return { total, counts };
}

/**
 * Degradation events since the last DreamCycle run started — the "latest run
 * was clean?" signal that the rolling 24h window cannot answer. The
 * `memory.injection` family is excluded — see `DEGRADATION_EVENT_FILTER`.
 */
function sinceLastRunObservabilityEvents(
  db: Database.Database,
  logger: AppServices['logger'],
): {
  runStartedAt: number | null;
  total: number;
  counts: Record<string, number>;
} {
  let runStartedAt: number | null = null;
  try {
    const row = db
      .prepare(
        "SELECT MAX(started_at) AS started_at FROM maintenance_runs WHERE job_name LIKE 'dreamcycle_%'",
      )
      .get() as { started_at: string | null };
    const parsed = parseEpochMs(row?.started_at);
    runStartedAt = parsed > 0 ? parsed : null;
  } catch (err) {
    // maintenance_runs may not exist yet on fresh DBs.
    logger.debug({ err }, 'maintenance run lookup failed');
  }
  const counts: Record<string, number> = {};
  let total = 0;
  if (runStartedAt !== null) {
    try {
      const rows = db
        .prepare(
          `SELECT event, COUNT(*) AS n FROM memory_observation_events WHERE ${DEGRADATION_EVENT_FILTER} AND CAST(created_at AS INTEGER) >= ? GROUP BY event`,
        )
        .all(runStartedAt) as Array<{ event: string; n: number | string }>;
      for (const row of rows) {
        counts[row.event] = Number(row.n);
        total += Number(row.n);
      }
    } catch (err) {
      // Table may not exist yet on fresh DBs — report empty.
      logger.debug({ err }, 'observability since-last-run query failed');
    }
  }
  return { runStartedAt, total, counts };
}

/**
 * Per-layer record counts for the pipeline status route.
 *
 * The L0–L3 mapping is defined *here*, as SQL over the tables themselves (it
 * used to also exist as a `MemoryPipeline` class that nothing called, and the two
 * disagreed: the class counted every `user`-scope row as L1, this query excludes
 * scene/persona rows):
 *   L0 = raw sessions/messages, L1 = atomic memories (non-scene/persona),
 *   L2 = scene clusters, L3 = persona rows.
 */
function buildLayerCounts(db: Database.Database): Array<{
  layer: string;
  label: string;
  recordCount: number;
  lastProcessedAt: string | null;
}> {
  const scalar = (sql: string): number => {
    const row = db.prepare(sql).get() as { n?: number | string } | undefined;
    return row?.n != null ? Number(row.n) : 0;
  };
  const lastProcessed = (sql: string): string | null =>
    (db.prepare(sql).get() as { t?: string } | undefined)?.t ?? null;

  const l1 = scalar(
    "SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND kind NOT IN ('scene', 'persona')",
  );
  const l2 = scalar("SELECT COUNT(*) AS n FROM memories WHERE kind = 'scene'");
  const l3 = scalar("SELECT COUNT(*) AS n FROM memories WHERE kind = 'persona'");

  return [
    {
      layer: 'L0',
      label: 'Raw Conversation',
      recordCount: scalar('SELECT COUNT(*) AS n FROM sessions'),
      lastProcessedAt: lastProcessed('SELECT MAX(created_at) AS t FROM sessions'),
    },
    {
      layer: 'L1',
      label: 'Atomic Memories',
      recordCount: l1,
      lastProcessedAt: lastProcessed(
        "SELECT MAX(updated_at) AS t FROM memories WHERE status = 'active' AND kind NOT IN ('scene', 'persona')",
      ),
    },
    {
      layer: 'L2',
      label: 'Scene Clusters',
      recordCount: l2,
      lastProcessedAt: lastProcessed(
        "SELECT MAX(updated_at) AS t FROM memories WHERE kind = 'scene'",
      ),
    },
    {
      layer: 'L3',
      label: 'User Persona',
      recordCount: l3,
      lastProcessedAt: lastProcessed(
        "SELECT MAX(updated_at) AS t FROM memories WHERE kind = 'persona'",
      ),
    },
  ];
}

export function registerMemoryRoutes(app: FastifyInstance, cfg: MemoryRouteConfig): void {
  // ---- Memories ----

  /** Distinct filter facet values (channels, kinds, agents, statuses) for dropdowns. */
  app.get('/api/memory/filters', async (_request, reply) => {
    try {
      const channels = (
        cfg.db
          .prepare(
            'SELECT DISTINCT source_channel FROM memories WHERE source_channel IS NOT NULL ORDER BY source_channel',
          )
          .all() as Array<{ source_channel: string }>
      ).map((r) => r.source_channel);
      // Every facet spans all statuses, not just the living set: the list is not
      // status-filtered by default, so a kind narrowed to `status='active'`
      // offered values whose rows the list would happily show — or, worse, hid a
      // kind that only exists among superseded/deleted rows.
      const kinds = (
        cfg.db.prepare('SELECT DISTINCT kind FROM memories ORDER BY kind').all() as Array<{
          kind: string;
        }>
      ).map((r) => r.kind);
      const agents = (
        cfg.db
          .prepare(
            'SELECT DISTINCT agent_id FROM memories WHERE agent_id IS NOT NULL ORDER BY agent_id',
          )
          .all() as Array<{ agent_id: string }>
      ).map((r) => r.agent_id);
      // Statuses come from the data, not a hardcoded list, so a legacy or
      // future value stays selectable.
      const statuses = (
        cfg.db
          .prepare('SELECT DISTINCT status FROM memories WHERE status IS NOT NULL')
          .all() as Array<{ status: string }>
      )
        .map((r) => r.status)
        .sort((a, b) => statusRank(a) - statusRank(b) || a.localeCompare(b));
      return reply.send({ channels, kinds, agents, statuses });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /** List / search memories */
  app.get('/api/memory', async (request, reply) => {
    try {
      const query = request.query as {
        q?: string;
        scope?: string;
        project_id?: string;
        agent_id?: string;
        visibility?: string;
        kind?: string;
        status?: string;
        channel?: string;
        offset?: string;
        limit?: string;
      };

      let sql = 'SELECT * FROM memories WHERE 1=1';
      const params: (string | number)[] = [];

      if (query.q) {
        sql += ' AND content LIKE ?';
        params.push(`%${query.q}%`);
      }
      if (query.scope && query.scope !== 'all') {
        sql += ' AND scope = ?';
        params.push(query.scope);
      }
      if (query.project_id && query.project_id !== 'all') {
        // Project memories are scope='project' rows whose scope_key holds the
        // project id — match exactly (LIKE matched unrelated channel ids).
        sql += " AND scope = 'project' AND scope_key = ?";
        params.push(query.project_id);
      }
      if (query.channel && query.channel !== 'all') {
        if (query.channel === 'none') {
          sql += ' AND source_channel IS NULL';
        } else {
          sql += ' AND source_channel = ?';
          params.push(query.channel);
        }
      }
      if (query.agent_id) {
        // 'none' = unowned/global memories (agent_id IS NULL)
        if (query.agent_id === 'none') {
          sql += ' AND agent_id IS NULL';
        } else {
          sql += ' AND agent_id = ?';
          params.push(query.agent_id);
        }
      }
      if (query.visibility && query.visibility !== 'all') {
        sql += ' AND visibility = ?';
        params.push(query.visibility);
      }
      if (query.kind && query.kind !== 'all') {
        sql += ' AND kind = ?';
        params.push(query.kind);
      }
      if (query.status && query.status !== 'all') {
        sql += ' AND status = ?';
        params.push(query.status);
      }

      sql += ' ORDER BY updated_at DESC';

      const limit = Math.min(parseInt(query.limit || '20', 10) || 20, 100);
      const offset = parseInt(query.offset || '0', 10) || 0;
      sql += ' LIMIT ? OFFSET ?';
      params.push(limit, offset);

      const rows = cfg.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

      const memories = rows.map((r: any) => ({
        id: r.id,
        scope: r.scope,
        scope_key: r.scope_key,
        kind: r.kind,
        content: typeof r.content === 'string' ? r.content : JSON.stringify(r.content),
        agent_id: r.agent_id || null,
        visibility: r.visibility || 'shared',
        status: r.status || 'active',
        confidence: r.confidence ?? 0.5,
        source_channel: r.source_channel || null,
        metadata: r.metadata ?? null,
        created_at: r.created_at,
        updated_at: r.updated_at,
      }));

      return reply.send(memories);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /** Get single memory */
  app.get<{ Params: { id: string } }>('/api/memory/:id', async (request, reply) => {
    try {
      const row = cfg.db.prepare('SELECT * FROM memories WHERE id = ?').get(request.params.id) as
        Record<string, unknown> | undefined;
      if (!row) return reply.status(404).send({ error: 'Memory not found' });
      // Scene rows store a relative digest path in `content` — resolve the
      // actual Markdown so the WebUI detail view shows the digest itself.
      if (row.kind === 'scene' && typeof row.content === 'string' && cfg.sceneBaseDir) {
        const refPath = row.content;
        // Only allow `scenes/<safe-name>.md` inside the scene base directory.
        if (refPath.startsWith('scenes/') && !refPath.includes('..') && refPath.endsWith('.md')) {
          try {
            const abs = path.join(cfg.sceneBaseDir, refPath);
            if (path.resolve(abs).startsWith(path.resolve(cfg.sceneBaseDir) + path.sep)) {
              row.sceneContent = readFileSync(abs, 'utf-8');
            }
          } catch (err) {
            // File missing/unreadable — frontend falls back to the raw refPath.
            cfg.services.logger.debug({ err, refPath }, 'scene digest unreadable');
          }
        }
      }
      return reply.send(row);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /** Update memory content */
  /** Update memory content and/or governance fields (visibility / agent_id / status) */
  app.put<{ Params: { id: string } }>('/api/memory/:id', async (request, reply) => {
    try {
      const body = request.body as {
        content?: string;
        visibility?: string;
        agent_id?: string | null;
        status?: string;
      };

      const hasGovernanceFields =
        body.visibility !== undefined || body.agent_id !== undefined || body.status !== undefined;
      if (typeof body.content !== 'string' && !hasGovernanceFields) {
        return reply
          .status(400)
          .send({ error: 'content is required (or visibility/agent_id/status to update)' });
      }

      const row = cfg.db.prepare('SELECT * FROM memories WHERE id = ?').get(request.params.id) as
        Record<string, unknown> | undefined;
      if (!row) return reply.status(404).send({ error: 'Memory not found' });

      // hygiene_checkpoint rows are machine-managed internal bookmarks (the
      // content is the last-check epoch timestamp) — rewriting content or
      // governance fields would corrupt MemoryHygiene's bookkeeping. Deletion
      // via DELETE /api/memory/:id is still allowed.
      if (row.kind === 'hygiene_checkpoint') {
        return reply.status(400).send({
          error:
            'hygiene_checkpoint is a machine-managed internal bookmark and cannot be updated via API',
        });
      }

      const repo = new MemoryRepository(cfg.db);

      // Governance fields only — no content rewrite, so the stored embedding
      // and FTS index stay valid and are left untouched.
      const governanceUpdate: {
        visibility?: string;
        agent_id?: string | null;
        status?: string;
      } = {};
      if (body.visibility !== undefined) {
        if (!VALID_VISIBILITIES.has(body.visibility)) {
          return reply
            .status(400)
            .send({ error: `visibility must be one of: ${[...VALID_VISIBILITIES].join(', ')}` });
        }
        governanceUpdate.visibility = body.visibility;
      }
      if (body.agent_id !== undefined) {
        governanceUpdate.agent_id = body.agent_id === null ? null : String(body.agent_id);
      }
      if (body.status !== undefined) {
        if (!(VALID_STATUSES as readonly string[]).includes(body.status)) {
          return reply.status(400).send({ error: `status must be ${VALID_STATUSES.join(' | ')}` });
        }
        governanceUpdate.status = body.status;
      }
      if (Object.keys(governanceUpdate).length > 0) {
        repo.update(request.params.id, governanceUpdate);
      }

      if (typeof body.content === 'string') {
        repo.update(request.params.id, { content: body.content });
        reindexLexicalTerms(cfg.db, request.params.id, body.content, cfg.services.logger);
        // The stored vector still describes the previous text; re-embedding is an
        // async provider call this route cannot make, so drop it — lexical and
        // FTS recall keep working, and the next write re-embeds.
        dropEmbedding(cfg.db, request.params.id, cfg.services.logger);
      }

      return reply.send({ ok: true, id: request.params.id });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /** Delete memory */
  app.delete<{ Params: { id: string } }>('/api/memory/:id', async (request, reply) => {
    try {
      const row = cfg.db.prepare('SELECT * FROM memories WHERE id = ?').get(request.params.id);
      if (!row) return reply.status(404).send({ error: 'Memory not found' });

      deleteMemoryWithDerivedStores(cfg.db, request.params.id, cfg.services.logger);
      return reply.send({ ok: true, id: request.params.id });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /**
   * Batch delete memories (TDAM v2.0.1-beta.2 "清空对话记忆" feature).
   * Body: { ids: string[] } — bounded at 200 to keep the sync SQLite work short.
   * Derived stores (memory_terms + embedding) are cleaned per id, same as the
   * single DELETE route.
   */
  app.post('/api/memory/batch-delete', async (request, reply) => {
    try {
      const body = request.body as { ids?: unknown };
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((id): id is string => typeof id === 'string')
        : [];
      if (ids.length === 0) {
        return reply.status(400).send({ error: 'ids must be a non-empty string array' });
      }
      if (ids.length > 200) {
        return reply.status(400).send({ error: 'ids must contain at most 200 entries' });
      }

      const deleted: string[] = [];
      const missing: string[] = [];
      const deleteAll = cfg.db.transaction(() => {
        for (const id of ids) {
          const row = cfg.db.prepare('SELECT id FROM memories WHERE id = ?').get(id);
          if (!row) {
            missing.push(id);
            continue;
          }
          deleteMemoryWithDerivedStores(cfg.db, id, cfg.services.logger);
          deleted.push(id);
        }
      });
      deleteAll();

      return reply.send({ ok: true, deleted, missing });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /**
   * Memory review queue — the memories a human should look at, and why.
   *
   * Memories only had after-the-fact deletion; this endpoint is the missing
   * "what should I look at" list. It is **read-only by design**: acting on an
   * item reuses the existing `DELETE /api/memory/:id` and
   * `/api/memory/batch-delete`, so there is no second write path to keep
   * consistent.
   *
   * There is deliberately **no `pending` status column**. Memories are read by
   * five lanes (retrieval, injection, persona, curation, API); a seventh
   * state would have to be honoured by every one of them or it would silently
   * leak into prompts. A review *view* over existing rows costs nothing and
   * cannot leak.
   *
   * The scan is a bounded recent window, not a full audit: this runs while a
   * phone is serving chat, and `content LIKE`/`GROUP BY` over the whole table is
   * the kind of query that shows up as latency. The full sweep is
   * `scripts/memory-sweep-volatile.ts` (one-off, §4 of the plan); this endpoint
   * answers "what has been growing lately".
   */
  app.get('/api/memory/review-queue', async (request, reply) => {
    try {
      const query = request.query as { limit?: string; window?: string };
      const limit = Math.min(Math.max(parseInt(query.limit || '50', 10) || 50, 1), 200);
      // Rows scanned before ranking: enough to find the recent junk on a phone,
      // small enough that the endpoint stays single-digit-ms per call.
      const window = Math.min(Math.max(parseInt(query.window || '500', 10) || 500, 50), 2000);

      const rows = cfg.db
        .prepare(
          `SELECT id, scope, scope_key, kind, content, confidence, status,
                  created_at, updated_at
             FROM memories
            WHERE status = 'active'
            ORDER BY created_at DESC
            LIMIT ?`,
        )
        .all(window) as Array<Record<string, unknown>>;

      const textOf = (row: Record<string, unknown>): string =>
        typeof row.content === 'string' ? row.content : JSON.stringify(row.content ?? '');

      // Duplicate groups are computed inside the same window, so a duplicate is
      // reported only when both copies are recent enough to be in it — an old
      // twin plus a new copy still shows one item, not a phantom pair.
      const groups = new Map<string, Array<Record<string, unknown>>>();
      for (const row of rows) {
        const key = `${row.scope}|${row.scope_key ?? ''}|${textOf(row).trim()}`;
        const bucket = groups.get(key);
        if (bucket) bucket.push(row);
        else groups.set(key, [row]);
      }

      const items: Array<Record<string, unknown>> = [];
      const usage = readInjectionUsage(cfg.db, cfg.services.logger);
      for (const row of rows) {
        const reasons: string[] = [];
        const content = textOf(row);
        if (assessDurability(content) === 'volatile') reasons.push('volatile');

        // Injected repeatedly, never once credited: the memory layer spent prompt
        // budget on it and the model never used it. This is the only reason in
        // the queue that measures *outcome* instead of shape — it is what tells
        // noise apart from a merely odd-looking fact.

        const bucket = groups.get(`${row.scope}|${row.scope_key ?? ''}|${content.trim()}`) ?? [];
        let duplicateOf: string | undefined;
        if (bucket.length > 1) {
          // Keep the newest of a duplicate group: the older copy is the one to
          // delete, and flagging the newest instead would make `batch-delete`
          // fight the writer that just refreshed it.
          const newest = bucket.reduce((a, b) =>
            parseInt(String(b.created_at ?? 0), 10) > parseInt(String(a.created_at ?? 0), 10)
              ? b
              : a,
          );
          if (newest.id !== row.id) {
            reasons.push('duplicate');
            duplicateOf = String(newest.id);
          }
        }

        const seen = usage.get(String(row.id));
        if (seen && seen.injected >= NEVER_REFERENCED_MIN_INJECTIONS && seen.referenced === 0) {
          reasons.push('never-referenced');
        }

        if (reasons.length === 0) continue;
        items.push({
          id: row.id,
          scope: row.scope,
          scope_key: row.scope_key ?? null,
          kind: row.kind,
          // The queue is a list, not a reader: 200 chars is enough to recognise
          // the row, and the full body is one `GET /api/memory/:id` away.
          content: content.length > 200 ? `${content.slice(0, 200)}…` : content,
          confidence: row.confidence ?? null,
          created_at: row.created_at,
          updated_at: row.updated_at,
          reasons,
          duplicate_of: duplicateOf ?? null,
        });
        if (items.length >= limit) break;
      }

      return reply.send({
        items,
        limit,
        window,
        scanned: rows.length,
        counts: {
          volatile: items.filter((i) => (i.reasons as string[]).includes('volatile')).length,
          duplicate: items.filter((i) => (i.reasons as string[]).includes('duplicate')).length,
          never_referenced: items.filter((i) =>
            (i.reasons as string[]).includes('never-referenced'),
          ).length,
        },
        generatedAt: Date.now(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /**
   * Memory pipeline status (TDAM `/v2/pipeline/status` analogue):
   * per-layer record counts, last DreamCycle phase runs, and memory
   * observability event counters. Read-only, computed live from the DB.
   */
  app.get('/api/memory/pipeline/status', async (_request, reply) => {
    try {
      const runRepo = new MaintenanceRunRepository(cfg.db);
      const dreamCycle = DREAMCYCLE_PHASES.map((phase) => {
        const run = runRepo.getLastRun(`dreamcycle_${phase}`);
        return {
          phase,
          status: run?.status ?? null,
          startedAt: run?.started_at ?? null,
          durationMs: run?.duration_ms ?? null,
          affectedRows: run?.affected_rows ?? null,
          error: run?.error ?? null,
        };
      });

      return reply.send({
        layers: buildLayerCounts(cfg.db),
        dreamCycle,
        // Recent-window counters only — the all-time count is dominated by
        // historical degradation and reads like a current fault otherwise.
        observability: recentObservabilityEvents(cfg.db, cfg.services.logger),
        observabilityAllTime: allTimeObservabilityEvents(cfg.db, cfg.services.logger),
        observabilitySinceLastRun: sinceLastRunObservabilityEvents(cfg.db, cfg.services.logger),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /**
   * Manual pipeline run trigger (DreamCycle runAll with force=true — heavy
   * phases are not grace-window-skipped). Fire-and-forget: the endpoint
   * returns immediately; poll /status for per-phase rows appearing.
   */
  app.post('/api/memory/pipeline/run', async (_request, reply) => {
    try {
      const dreamCycle = cfg.services.dreamCycle;
      if (!dreamCycle) {
        return reply.status(503).send({ error: 'DreamCycle not configured' });
      }
      dreamCycle
        .runAll({ force: true })
        .catch((err: unknown) => cfg.services.logger.warn({ err }, 'Manual DreamCycle run failed'));
      return reply.send({ ok: true, started: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  // ---- Persona ----

  /** Get current persona */
  app.get('/api/persona', async (_request, reply) => {
    try {
      if (cfg.services.approvalGate) {
        // PersonaStore is accessed via memoryRepo
        const personaStore = (cfg.services as any).personaStore;
        if (personaStore?.get) {
          const persona = personaStore.get();
          return reply.send(persona || {});
        }
      }

      // Fallback: read directly from memories table
      const row = cfg.db
        .prepare(
          "SELECT * FROM memories WHERE kind = 'persona' AND scope = 'user' ORDER BY updated_at DESC LIMIT 1",
        )
        .get() as Record<string, unknown> | undefined;

      if (row) {
        try {
          return reply.send(JSON.parse(row.content as string));
        } catch (err) {
          cfg.services.logger.debug({ err }, 'stored JSON unreadable');
          return reply.send({});
        }
      }
      return reply.send({});
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });

  /** Save persona (full replacement) */
  app.put('/api/persona', async (request, reply) => {
    try {
      const persona = request.body as Record<string, unknown>;
      if (!persona || typeof persona !== 'object') {
        return reply.status(400).send({ error: 'Invalid persona data' });
      }

      // Try via PersonaStore first
      const personaStore = (cfg.services as any).personaStore;
      if (personaStore?.save) {
        const { createEmptyPersona } = await import('../../memory/persona-model.js');
        const base = personaStore.get() ?? createEmptyPersona();
        const updated = { ...base, ...persona, lastUpdated: new Date().toISOString() };
        personaStore.save(updated);
        recordPersonaManualOverride(cfg, base, updated);
        return reply.send({ ok: true });
      }

      // Fallback: write directly to memories table
      const saved = { ...persona, lastUpdated: new Date().toISOString() };
      const content = JSON.stringify(saved);
      const existing = cfg.db
        .prepare(
          "SELECT id, content FROM memories WHERE kind = 'persona' AND scope = 'user' LIMIT 1",
        )
        .get() as { id: string; content: string } | undefined;

      if (existing) {
        // Route through the repository (syncs jieba FTS) and refresh the
        // derived stores — lexical terms and the stale vector — the same way
        // PUT /:id above does. The old raw UPDATE left all three stale.
        new MemoryRepository(cfg.db).update(existing.id, { content });
        reindexLexicalTerms(cfg.db, existing.id, content, cfg.services.logger);
        dropEmbedding(cfg.db, existing.id, cfg.services.logger);
      } else {
        // create() syncs jieba FTS internally; terms need explicit indexing.
        const created = new MemoryRepository(cfg.db).create({
          id: '__persona__',
          scope: 'user',
          scope_key: '__persona__',
          kind: 'persona',
          content,
          visibility: 'shared',
        });
        reindexLexicalTerms(cfg.db, created.id, content, cfg.services.logger);
      }

      // The replaced row is the `before` half of the override diff; an unparseable
      // one counts as "no prior persona" — recording the edit matters more than
      // reconstructing a corrupt row.
      let before: unknown = null;
      try {
        before = existing ? JSON.parse(existing.content) : null;
      } catch (err) {
        cfg.services.logger.debug({ err }, 'persona read before save failed');
        before = null;
      }
      recordPersonaManualOverride(cfg, before, saved);

      return reply.send({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });
}
