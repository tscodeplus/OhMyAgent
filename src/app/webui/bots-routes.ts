/**
 * Bot layer WebUI API (MyDocs/BOT_FEATURE_PLAN.md §16).
 *
 * The WebUI answers three questions about a bot — what is it doing, did it
 * finish, can I act on it — so the payloads here are shaped for a *board*, not
 * for a config editor: `GET /api/bots` returns every bot with its live counts,
 * `GET /api/bots/:botId` returns one bot's running and recent jobs, and the job
 * endpoints cover the detail page (output pages, cancel, rerun, continue).
 *
 * Two rules the plan makes non-negotiable and this module follows:
 *
 *  - **Output is paged, never returned whole** (§16.4–16.5). A `npm test` can
 *    produce megabytes; the list payload carries one progress line, and the
 *    detail page reads `offset`/`limit` pages from the same
 *    `plane.readOutput()` the `worker_output` tool uses — so the browser and the
 *    model see byte-identical pages.
 *  - **The layer off is a payload, not a 500** (§17.1). With `bots:` absent (or
 *    `bots.enabled: false`) every route answers `{ enabled: false, … }` without
 *    touching a table: the WebUI renders its "how to enable" empty state, and no
 *    code path that predates this layer changes. The disabled answer also carries
 *    `configured`, because §17.1 keeps the WebUI entry point in the second case
 *    and hides it in the first — a client cannot infer that from `enabled`.
 *
 * Nothing here decides policy: cancel/rerun/continue go through `WorkerPlane`, so
 * the concurrency slot, the hourly budget and the `(worker, cwd)` lock apply to a
 * click in the browser exactly as they apply to `worker_run` from a chat.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { statSync } from 'node:fs';
import type Database from 'better-sqlite3';
import type { AppConfig } from '../types.js';
import type { BotRuntime } from '../composers/bot-runtime.js';
import type { BotBindingRow, BotRow } from '../../memory/repositories/bot-repository.js';
import type {
  WorkerJobRow,
  WorkerJobStatus,
} from '../../memory/repositories/worker-job-repository.js';
import { parseRejectionHead, type StageSegment, type WorkerRejection } from '../../bots/types.js';
import { buildRemoteCommand } from '../../bots/ssh-transport.js';
import { parseEpochMs } from '../../shared/timestamp.js';
import { isValidBotChannelKey } from '../../channel/channel-accounts.js';

/** Rows per job list. The board shows a page, the detail page shows one job. */
const DEFAULT_JOB_LIMIT = 20;
const MAX_JOB_LIMIT = 100;
/** Rounds of one task the detail payload carries (the card shows them in a list). */
const FAMILY_LIMIT = 10;
/** Output page size: the same 8 KB `worker_output` defaults to (§16.5). */
const DEFAULT_OUTPUT_LIMIT = 8 * 1024;
const MAX_OUTPUT_LIMIT = 64 * 1024;

/** One job as the board renders it — never the output, only its last line. */
export interface BotJobSummary {
  id: string;
  botId: string;
  workerId: string;
  harness: string;
  cwd: string;
  status: WorkerJobStatus;
  /** Epoch ms; the card's elapsed is `(endedAt ?? now) - startedAt`. */
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  sessionRef: string | null;
  channel: string;
  chatId: string;
  requestedBy: string;
  needsApproval: boolean;
  /**
   * The last non-empty line of the row's tail — the card's one progress line
   * (§16.4). `null` while a job has not written anything yet; the WebUI then
   * falls back to the `bots.job.updated` push it received.
   */
  progressLine: string | null;
  /** Present when the row is a refusal: a rule stopped it, the agent did not fail. */
  rejection: WorkerRejection | null;
  /**
   * How many bytes of output there are, so a card can ask for the tail.
   *
   * The card's "expand" shows at most {@link JOB_CARD_MAX_LINES} lines (§16.4) and
   * must not download the head of a 5 MB log to find them: with this number it
   * requests `offset = max(0, outputBytes - 4096)` from the paging endpoint instead.
   */
  outputBytes: number;
  /** Human title of the task (v45); `null` on rows from before the column existed. */
  title: string | null;
  /** Head of this job's chain (v45): itself for a fresh dispatch. */
  rootJobId: string | null;
  /** 1 for a fresh dispatch, the parent's round + 1 for a rerun/continue. */
  round: number;
  /** The stage timeline the plane recorded (v45), oldest first. */
  stageHistory: StageSegment[];
  /** Resolved wall-clock budget (v46); `null` on rows from before the column. */
  timeoutMs: number | null;
}

/** A job plus the fields only the detail page shows. */
export interface BotJobDetail extends BotJobSummary {
  prompt: string;
  /** The far-side command line, for the detail page's "copy command" (§16.5). */
  command: string | null;
  /** `output_head` + `output_tail` as the row holds them (the paged pane is separate). */
  outputHead: string | null;
  outputTail: string | null;
  /** True once the output spilled to a file — the pane has more than head+tail. */
  spilled: boolean;
  triggerMsg: string | null;
}

/** One binding, with whether it comes from `config.yaml` (and so comes back). */
export interface BotBindingView {
  botId: string;
  channel: string;
  chatId: string;
  /**
   * The row's own provenance (`bot_bindings.source`, migration-v42), not a
   * recomputation from the current config: a config binding the file has since
   * dropped is *deleted* by the sync, so a surviving row's source is the honest
   * answer to "would unlinking this stick".
   */
  fromConfig: boolean;
}

/** One bot in the overview grid. */
export interface BotOverview {
  id: string;
  name: string;
  agentId: string;
  memoryScope: string;
  /** Worker ids this bot may dispatch to (`bots.items[].workers`). */
  workers: string[];
  bindings: BotBindingView[];
  running: number;
  queued: number;
  lastJob: BotJobSummary | null;
}

/** One worker row for the settings table (§16.6 ②). */
export interface BotWorkerView {
  id: string;
  host: string;
  port: number;
  user: string;
  os: string;
  harnesses: string[];
  status: string;
  lastSeenAt: number | null;
}

export interface BotsRouteConfig {
  db: Database.Database;
  getConfig: () => AppConfig;
  /**
   * The mounted runtime, or `undefined` while the layer is off.
   *
   * A getter, not a value: `bootstrap()` sets `services.bots` before the routes
   * are registered, and tests want to register the module without a runtime at
   * all — which is also the inert path these routes must survive.
   */
  getRuntime: () => BotRuntime | undefined;
}

/** Clamp `limit` into `1..max`, falling back to `fallback` when unparsable. */
function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(1, parsed), max);
}

/** `before` is an exclusive epoch-ms cursor; anything unparsable means "no cursor". */
function parseCursor(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The last non-empty line of a job's tail.
 *
 * A CLI's conclusion is its final line, and the row keeps only the tail (§5.2), so
 * this is both the card's progress line and the reason a finished job needs no
 * second read. Long lines are cut here rather than in CSS: a 4 000-character line
 * would otherwise be sent to every board refresh.
 */
function lastOutputLine(text: string | null): string | null {
  if (!text) return null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (line) return line.length > 300 ? `${line.slice(0, 300)}…` : line;
  }
  return null;
}

/**
 * How many bytes of output this job has, without reading it.
 *
 * A spilled job's size is the file's, a short job's is its head+tail — the same
 * two storages `plane.readOutput()` answers from, so the offset a card computes
 * from this number lands inside the text the detail pane will show.
 */
function outputByteLength(row: WorkerJobRow): number {
  if (row.output_full) {
    try {
      return statSync(row.output_full).size;
    } catch {
      // A deleted or unreadable spill file: fall back to the row's own copy, which
      // is what `readOutput()` serves in the same situation.
    }
  }
  return Buffer.byteLength([row.output_head ?? '', row.output_tail ?? ''].join('\n\n'), 'utf8');
}

/**
 * `worker_jobs.stage_log` is JSON written by the plane; a malformed value (an
 * older/newer process, a truncated write) must degrade to an empty timeline, not
 * break the whole board.
 */
function parseStageHistory(raw: string | null): StageSegment[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): StageSegment[] => {
      if (typeof item !== 'object' || item === null) return [];
      const record = item as Record<string, unknown>;
      if (typeof record.stage !== 'string' || typeof record.startedAt !== 'number') return [];
      return [
        {
          stage: record.stage,
          startedAt: record.startedAt,
          ...(typeof record.endedAt === 'number' ? { endedAt: record.endedAt } : {}),
        },
      ];
    });
  } catch {
    return [];
  }
}

function toJobSummary(row: WorkerJobRow): BotJobSummary {
  return {
    id: row.id,
    botId: row.bot_id,
    workerId: row.worker_id,
    harness: row.harness,
    cwd: row.cwd,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    exitCode: row.exit_code,
    sessionRef: row.session_ref,
    channel: row.channel,
    chatId: row.chat_id,
    requestedBy: row.requested_by,
    needsApproval: row.needs_approval,
    progressLine: lastOutputLine(row.output_tail ?? row.output_head),
    rejection: parseRejectionHead(row.output_head) ?? null,
    outputBytes: outputByteLength(row),
    title: row.title,
    rootJobId: row.root_job_id,
    round: row.round_no,
    stageHistory: parseStageHistory(row.stage_log),
    timeoutMs: row.timeout_ms,
  };
}

/**
 * The command line a job ran, rebuilt from `workers:` config.
 *
 * Rebuilt rather than stored: the row records what happened (harness, cwd,
 * session), and `buildRemoteCommand` is the single formatter for the runner
 * contract (§7.2). A worker removed from the config since then yields `null`
 * instead of a guessed command line.
 */
function jobCommand(config: AppConfig, row: WorkerJobRow): string | null {
  const worker = (config.workers ?? []).find((item) => item.id === row.worker_id);
  if (!worker) return null;
  return buildRemoteCommand({
    shell: worker.shell,
    runner: worker.runner,
    harness: row.harness,
    cwd: row.cwd,
    os: worker.os,
    ...(row.harness === 'exec' ? { execShell: worker.exec_shell } : {}),
    ...(row.session_ref ? { resume: row.session_ref } : {}),
  });
}

function toJobDetail(config: AppConfig, row: WorkerJobRow): BotJobDetail {
  return {
    ...toJobSummary(row),
    prompt: row.prompt,
    command: jobCommand(config, row),
    outputHead: row.output_head,
    outputTail: row.output_tail,
    spilled: row.output_full !== null,
    triggerMsg: row.trigger_msg,
  };
}

function toBindingView(row: BotBindingRow): BotBindingView {
  return {
    botId: row.bot_id,
    channel: row.channel,
    chatId: row.chat_id,
    fromConfig: row.source === 'config',
  };
}

/** `policy_json` is the layer's own blob; a malformed one must not break a list. */
function botWorkers(config: AppConfig, botId: string): string[] {
  const bot = (config.bots?.items ?? []).find((item) => item.id === botId);
  return [...(bot?.workers ?? [])];
}

function toOverview(config: AppConfig, runtime: BotRuntime, row: BotRow): BotOverview {
  const live = runtime.workerJobRepository.listLive().filter((job) => job.bot_id === row.id);
  const recent = runtime.workerJobRepository.listByBot(row.id, 1);
  return {
    id: row.id,
    name: row.name,
    agentId: row.agent_id,
    memoryScope: row.memory_scope,
    workers: botWorkers(config, row.id),
    bindings: runtime.botRepository.listBindings(row.id).map(toBindingView),
    running: live.filter((job) => job.status === 'running').length,
    queued: live.filter((job) => job.status === 'queued').length,
    lastJob: recent[0] ? toJobSummary(recent[0]) : null,
  };
}

export function registerBotsRoutes(app: FastifyInstance, cfg: BotsRouteConfig): void {
  /**
   * Is there a `bots:` section at all? (§17.1)
   *
   * The WebUI keeps its entry point while the layer is *configured but off* — the
   * empty state that says how to switch it on — and hides it while the section is
   * absent. `enabled: false` alone cannot tell those apart, so the disabled
   * payload says which one it is. Read from the config, never from a table: the
   * inert path must not touch the database.
   */
  const isConfigured = (): boolean => cfg.getConfig().bots !== undefined;

  /**
   * The runtime, or `undefined` after the disabled payload has been sent.
   *
   * Every route starts with this so "layer off" cannot drift into a 500 or an
   * accidental table read (§17.1) — the shape of the disabled answer is part of
   * the contract the WebUI's empty state reads.
   */
  const live = <T>(reply: FastifyReply, disabled: T): BotRuntime | undefined => {
    const runtime = cfg.getRuntime();
    if (!runtime) {
      reply.send({ configured: isConfigured(), ...disabled });
      return undefined;
    }
    return runtime;
  };

  // ── Overview grid (§16.2) ──
  app.get('/api/bots', async (_request, reply) => {
    const runtime = live<{ enabled: false; bots: BotOverview[] }>(reply, {
      enabled: false,
      bots: [],
    });
    if (!runtime) return reply;
    const config = cfg.getConfig();
    return reply.send({
      enabled: true,
      // Serving the board at all means the section exists, so the two flags can
      // never contradict each other in the enabled answer.
      configured: true,
      bots: runtime.botRepository.list().map((row) => toOverview(config, runtime, row)),
    });
  });

  // ── Workers (settings table, §16.6 ②) ──
  // Read from the table, not from `workers:`: `status` / `last_seen_at` are what
  // the health probe writes, and they are the only thing that distinguishes
  // "configured" from "reachable".
  app.get('/api/bots/workers', async (_request, reply) => {
    const runtime = live<{ enabled: false; workers: BotWorkerView[] }>(reply, {
      enabled: false,
      workers: [],
    });
    if (!runtime) return reply;
    const workers: BotWorkerView[] = runtime.workerRepository.list().map((row) => ({
      id: row.id,
      host: row.host,
      port: row.port,
      user: row.ssh_user,
      os: row.os,
      harnesses: row.harnesses,
      status: row.status,
      lastSeenAt: row.last_seen_at,
    }));
    return reply.send({ enabled: true, workers });
  });

  // ── "Test SSH" (§16.6 ②): the probe `/bot health` runs ──
  app.post('/api/bots/workers/:workerId/health', async (request, reply) => {
    const runtime = live<{ enabled: false; ok: false }>(reply, { enabled: false, ok: false });
    if (!runtime) return reply;
    const { workerId } = request.params as { workerId: string };
    const query = request.query as Record<string, string | undefined> | undefined;
    const body = (request.body ?? {}) as { botId?: unknown };
    // Bot-scoped when the caller names one: a bot may only probe the workers it
    // may dispatch to, and `probe()` answers `unknown` for anything else (§9.1).
    const botId =
      typeof body.botId === 'string' && body.botId.length > 0
        ? body.botId
        : query?.botId || undefined;
    const probe = await runtime.health.probe(workerId, botId);
    // A probe never throws (§17.2) — an unreachable host is an answer, not a 500.
    return reply.send({ enabled: true, ok: probe.status === 'ok', probe });
  });

  // ── Bindings (settings table + "claim this chat", §16.6 ①) ──
  app.get('/api/bots/bindings', async (_request, reply) => {
    const runtime = live<{ enabled: false; bindings: BotBindingView[] }>(reply, {
      enabled: false,
      bindings: [],
    });
    if (!runtime) return reply;
    return reply.send({
      enabled: true,
      bindings: runtime.botRepository.listAllBindings().map(toBindingView),
    });
  });

  app.post('/api/bots/:botId/bindings', async (request, reply) => {
    const runtime = live<{ enabled: false; ok: false }>(reply, { enabled: false, ok: false });
    if (!runtime) return reply;
    const { botId } = request.params as { botId: string };
    const body = (request.body ?? {}) as { channel?: unknown; chatId?: unknown };
    const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
    const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
    if (!channel || !chatId) {
      return reply
        .status(400)
        .send({ error: 'Bad Request', message: 'channel and chatId are required' });
    }
    if (!isValidBotChannelKey(channel)) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: `Invalid channel '${channel}': use a base channel or <channel>:<accountId>`,
      });
    }
    if (!runtime.botRepository.findById(botId)) {
      return reply.status(404).send({ error: 'Not Found', message: `no bot '${botId}'` });
    }
    // `'*'` is "every chat on this channel": the operator's own browser for
    // webui (§9.2), or a deliberate channel-level binding for an IM channel
    // (e.g. qq → the 运维 bot). It is only reachable from here, never from
    // `config.yaml`, and an exact chat binding still wins over it.
    runtime.botRepository.bind({ channel, chatId, botId });
    return reply.send({ enabled: true, ok: true });
  });

  app.delete('/api/bots/:botId/bindings/:channel/:chatId', async (request, reply) => {
    const runtime = live<{ enabled: false; ok: false }>(reply, { enabled: false, ok: false });
    if (!runtime) return reply;
    const { botId, channel, chatId } = request.params as {
      botId: string;
      channel: string;
      chatId: string;
    };
    const row = runtime.botRepository
      .listAllBindings()
      .find(
        (binding) =>
          binding.bot_id === botId && binding.channel === channel && binding.chat_id === chatId,
      );
    // Another bot's binding is reported as absent, not deleted: the same scoping
    // `/bot job` and `/bot kill` apply to an id the caller does not own.
    if (!row) return reply.status(404).send({ error: 'Not Found', message: 'no such binding' });
    runtime.botRepository.unbind(channel, chatId);
    return reply.send({ enabled: true, ok: true });
  });

  // ── One bot's board (§16.3) ──
  app.get('/api/bots/:botId', async (request, reply) => {
    const runtime = live<{ enabled: false; bot: null }>(reply, { enabled: false, bot: null });
    if (!runtime) return reply;
    const { botId } = request.params as { botId: string };
    const row = runtime.botRepository.findById(botId);
    if (!row) return reply.status(404).send({ error: 'Not Found', message: `no bot '${botId}'` });
    const config = cfg.getConfig();
    const liveJobs = runtime.workerJobRepository.listLive().filter((job) => job.bot_id === botId);
    // "Recent" is the *finished* zone of the board (§16.3): a live job belongs to
    // the running zone above it, and listing it twice would be one card too many.
    const recent = runtime.workerJobRepository
      .listByBot(botId, DEFAULT_JOB_LIMIT)
      .filter((job) => job.status !== 'queued' && job.status !== 'running');

    return reply.send({
      enabled: true,
      bot: toOverview(config, runtime, row),
      running: liveJobs.map(toJobSummary),
      needsApproval: liveJobs.filter((job) => job.needs_approval).map(toJobSummary),
      recent: recent.map(toJobSummary),
    });
  });

  // ── One bot's job list (paged; the board's "recent" zone pages with it) ──
  app.get('/api/bots/:botId/jobs', async (request, reply) => {
    const runtime = live<{ enabled: false; jobs: BotJobSummary[] }>(reply, {
      enabled: false,
      jobs: [],
    });
    if (!runtime) return reply;
    const { botId } = request.params as { botId: string };
    if (!runtime.botRepository.findById(botId)) {
      return reply.status(404).send({ error: 'Not Found', message: `no bot '${botId}'` });
    }
    const query = request.query as Record<string, string | undefined> | undefined;
    const limit = parseLimit(query?.limit, DEFAULT_JOB_LIMIT, MAX_JOB_LIMIT);
    const rows = runtime.workerJobRepository.listByBot(botId, limit, parseCursor(query?.before));
    return reply.send({
      enabled: true,
      jobs: rows.map(toJobSummary),
      // A full page means "there may be more"; the next call passes the last row's
      // `startedAt` as `before`.
      hasMore: rows.length === limit,
    });
  });

  // ── Job detail (§16.5) ──
  // `/api/bots/jobs/...` sits beside `/api/bots/:botId`: the static `jobs` segment
  // wins over the parameter, so both routes coexist.
  app.get('/api/bots/jobs/:jobId', async (request, reply) => {
    const runtime = live<{ enabled: false; job: null }>(reply, { enabled: false, job: null });
    if (!runtime) return reply;
    const { jobId } = request.params as { jobId: string };
    const row = runtime.workerJobRepository.findById(jobId);
    if (!row) return reply.status(404).send({ error: 'Not Found', message: `no job '${jobId}'` });
    return reply.send({
      enabled: true,
      job: toJobDetail(cfg.getConfig(), row),
      botId: row.bot_id,
      // The rounds of this task, newest first. A rerun/continue is a new row, so
      // a card keyed on the dispatch would otherwise freeze on round 1 forever;
      // the family is what lets it follow the task instead of one row of it.
      family: runtime.workerJobRepository
        .listByRoot(row.root_job_id ?? row.id, FAMILY_LIMIT)
        .map(toJobSummary),
    });
  });

  // ── Output pages: the pane's only source (§16.5) ──
  app.get('/api/bots/jobs/:jobId/output', async (request, reply) => {
    const runtime = live<{ enabled: false; text: string; eof: true }>(reply, {
      enabled: false,
      text: '',
      eof: true,
    });
    if (!runtime) return reply;
    const { jobId } = request.params as { jobId: string };
    const query = request.query as Record<string, string | undefined> | undefined;
    const offset = parseCursor(query?.offset) ?? 0;
    const limit = parseLimit(query?.limit, DEFAULT_OUTPUT_LIMIT, MAX_OUTPUT_LIMIT);
    const row = runtime.workerJobRepository.findById(jobId);
    if (!row) return reply.status(404).send({ error: 'Not Found', message: `no job '${jobId}'` });
    const page = await runtime.plane.readOutput(row.bot_id, jobId, { offset, limit });
    if (!page) {
      // The row exists but the plane refused it (bot mismatch): report the refusal
      // rather than an empty page that looks like a finished job.
      return reply.status(404).send({ error: 'Not Found', message: `no output for '${jobId}'` });
    }
    return reply.send({
      enabled: true,
      text: page.text,
      offset: page.offset,
      nextOffset: page.nextOffset,
      totalBytes: page.totalBytes,
      eof: page.eof,
      ...(page.live ? { live: true } : {}),
    });
  });

  // ── Actions: stop, rerun, continue (§16.4, §16.5) ──
  app.post('/api/bots/jobs/:jobId/cancel', async (request, reply) => {
    const runtime = live<{ enabled: false; ok: false }>(reply, { enabled: false, ok: false });
    if (!runtime) return reply;
    const { jobId } = request.params as { jobId: string };
    const row = runtime.workerJobRepository.findById(jobId);
    if (!row) return reply.status(404).send({ error: 'Not Found', message: `no job '${jobId}'` });
    const result = await runtime.plane.cancel(row.bot_id, jobId);
    // A settled job is not an error: `cancelled: false` plus its state is the
    // honest answer, and the pane refetches instead of claiming a stop.
    return reply.send({ enabled: true, ok: result.cancelled, ...result });
  });

  app.post('/api/bots/jobs/:jobId/rerun', async (request, reply) => {
    const runtime = live<{ enabled: false; ok: false }>(reply, { enabled: false, ok: false });
    if (!runtime) return reply;
    const { jobId } = request.params as { jobId: string };
    const row = runtime.workerJobRepository.findById(jobId);
    if (!row) return reply.status(404).send({ error: 'Not Found', message: `no job '${jobId}'` });
    // The wake needs a session to run in. The caller may name the one it is in
    // (the WebUI knows it); otherwise the job's own session is the conversation
    // the result belongs to. Neither exists for a route-created row: say so
    // instead of dispatching a job nothing will report back.
    const body = (request.body ?? {}) as { sessionId?: unknown };
    const sessionId =
      (typeof body.sessionId === 'string' && body.sessionId.trim()) || row.session_id || null;
    // Same prompt, same target, a fresh harness session: a rerun is "do that
    // again", so carrying `session_ref` over would continue it instead.
    const result = await runtime.plane.run({
      botId: row.bot_id,
      harness: row.harness,
      prompt: row.prompt,
      cwd: row.cwd,
      workerId: row.worker_id,
      channel: row.channel,
      chatId: row.chat_id,
      requestedBy: row.requested_by,
      sessionId,
      triggerMsg: null,
      // A rerun is the next round of the same task: same root, round + 1.
      parentJobId: row.id,
      // Name every round after the task itself: chaining the parent's title
      // grows "… · rerun round 2 · rerun round 3" once per round, and the round
      // is already a badge on the card.
      title:
        runtime.workerJobRepository.findById(row.root_job_id ?? row.id)?.title ??
        row.title ??
        row.id,
    });
    return reply.send({
      enabled: true,
      ok: result.status !== 'rejected',
      notify: sessionId !== null,
      ...result,
    });
  });

  app.post('/api/bots/jobs/:jobId/continue', async (request, reply) => {
    const runtime = live<{ enabled: false; ok: false }>(reply, { enabled: false, ok: false });
    if (!runtime) return reply;
    const { jobId } = request.params as { jobId: string };
    const row = runtime.workerJobRepository.findById(jobId);
    if (!row) return reply.status(404).send({ error: 'Not Found', message: `no job '${jobId}'` });
    if (!row.session_ref) {
      return reply.status(409).send({
        error: 'Conflict',
        message: 'this job has no harness session to continue',
        code: 'no_session',
      });
    }
    const body = (request.body ?? {}) as { prompt?: unknown; sessionId?: unknown };
    const sessionId =
      (typeof body.sessionId === 'string' && body.sessionId.trim()) || row.session_id || null;
    const prompt =
      typeof body.prompt === 'string' && body.prompt.trim().length > 0
        ? body.prompt.trim()
        : // The button promises "same session, one more turn"; the harness needs a
          // prompt to run at all, and an empty one makes codex/claude exit at once.
          'Continue where you left off and report what you did.';
    const result = await runtime.plane.run({
      botId: row.bot_id,
      harness: row.harness,
      prompt,
      cwd: row.cwd,
      workerId: row.worker_id,
      channel: row.channel,
      chatId: row.chat_id,
      requestedBy: row.requested_by,
      sessionRef: row.session_ref,
      sessionId,
      triggerMsg: null,
      // A continue is one more round of the same task: same root, round + 1.
      parentJobId: row.id,
      // Same rule as a rerun: the task name, not the chain after the task itself: chaining the parent's title
      // grows "… · round after round" once per round, and the round
      // is already a badge on the card.
      title:
        runtime.workerJobRepository.findById(row.root_job_id ?? row.id)?.title ??
        row.title ??
        row.id,
    });
    return reply.send({
      enabled: true,
      ok: result.status !== 'rejected',
      notify: sessionId !== null,
      ...result,
    });
  });

  // ── The chat beside the board (§16.3) ──
  // A bot converses through its channels, so the panel shows the newest transcript
  // of the bot's primary *IM* binding. A `webui` binding is skipped on purpose:
  // those chats live in 对话 and have no separate transcript to show.
  app.get('/api/bots/:botId/chat', async (request, reply) => {
    const runtime = live<{ enabled: false; chat: null }>(reply, { enabled: false, chat: null });
    if (!runtime) return reply;
    const { botId } = request.params as { botId: string };
    if (!runtime.botRepository.findById(botId)) {
      return reply.status(404).send({ error: 'Not Found', message: `no bot '${botId}'` });
    }
    const bindings = runtime.botRepository
      .listBindings(botId)
      .filter((binding) => binding.channel !== 'webui');
    if (bindings.length === 0) return reply.send({ enabled: true, chat: null });

    const findNewestExact = cfg.db.prepare(
      `SELECT id, channel, external_chat_id, title, updated_at
         FROM sessions
        WHERE channel = ? AND external_chat_id = ?
        ORDER BY updated_at DESC
        LIMIT 1`,
    );
    // A base-channel binding (legacy config or the settings wildcard) matches
    // both the legacy bare channel row and every account-scoped row
    // (`telegram:<id>`); an account-scoped binding matches only that account.
    const findNewestForBase = cfg.db.prepare(
      `SELECT id, channel, external_chat_id, title, updated_at
         FROM sessions
        WHERE (channel = ? OR channel LIKE ? || ':%') AND external_chat_id = ?
        ORDER BY updated_at DESC
        LIMIT 1`,
    );
    type ChatRow = {
      id: string;
      channel: string;
      external_chat_id: string | null;
      title: string | null;
      updated_at: string;
    };
    let newest: ChatRow | null = null;
    let newestAt = 0;
    for (const binding of bindings) {
      const row = (
        binding.channel.includes(':')
          ? findNewestExact.get(binding.channel, binding.chat_id)
          : findNewestForBase.get(binding.channel, binding.channel, binding.chat_id)
      ) as ChatRow | undefined;
      if (!row) continue;
      // `sessions.updated_at` is a TEXT column that app code writes as ISO-8601 as
      // well as SQLite's bare-millis default, so the ordering comparison goes
      // through the one parser that understands both.
      const at = parseEpochMs(row.updated_at);
      if (!newest || at > newestAt) {
        newest = row;
        newestAt = at;
      }
    }
    if (!newest) return reply.send({ enabled: true, chat: null });

    return reply.send({
      enabled: true,
      chat: {
        sessionId: newest.id,
        channel: newest.channel,
        chatId: newest.external_chat_id,
        title: newest.title,
        updatedAt: newestAt,
      },
    });
  });
}
