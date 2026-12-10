/**
 * Bot layer payloads (`src/app/webui/bots-routes.ts`, MyDocs/BOT_FEATURE_PLAN.md §16).
 *
 * Hand-mirrored from the server on purpose, like every other `ui/src/types/*`
 * module: the UI build has no access to the server's TypeScript project, and a
 * generated client would be the only place in this repo with one. The server file
 * documents the same shapes, so a drift shows up as a type error in the route
 * test rather than a blank panel.
 */

/** `worker_jobs.status` — `rejected` and `orphaned` are states, not failures (§5.4, §7.5). */
export type BotJobStatus =
  'queued' | 'running' | 'success' | 'error' | 'timeout' | 'cancelled' | 'orphaned' | 'rejected';

/** The machine-readable refusal code of a rejected dispatch (§5.4). */
export interface BotJobRejection {
  reason: string;
  detail?: Record<string, string | number>;
}

/** One job as the board renders it — never the output, only its last line. */
export interface BotJobSummary {
  id: string;
  botId: string;
  workerId: string;
  harness: string;
  cwd: string;
  status: BotJobStatus;
  /** Epoch ms. */
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  sessionRef: string | null;
  channel: string;
  chatId: string;
  requestedBy: string;
  needsApproval: boolean;
  /** Last line of the row's tail; `null` until the job has written anything. */
  progressLine: string | null;
  rejection: BotJobRejection | null;
  /**
   * How many bytes of output there are, so a card can ask for the tail instead of
   * downloading the whole log (§16.4).
   */
  outputBytes: number;
}

/** A job plus what only the detail page shows. */
export interface BotJobDetail extends BotJobSummary {
  prompt: string;
  /** The far-side command line, for "copy command". */
  command: string | null;
  outputHead: string | null;
  outputTail: string | null;
  /** True once the output spilled to a file — the pane has more than head+tail. */
  spilled: boolean;
  triggerMsg: string | null;
}

/** One `(channel, chat)` → bot binding. */
export interface BotBinding {
  botId: string;
  channel: string;
  chatId: string;
  /** Comes from `config.yaml`, so a next boot re-applies it. */
  fromConfig: boolean;
}

/** One bot in the overview grid. */
export interface BotOverview {
  id: string;
  name: string;
  agentId: string;
  memoryScope: string;
  workers: string[];
  bindings: BotBinding[];
  running: number;
  queued: number;
  needsYou: number;
  requireApprovalCount: number;
  lastJob: BotJobSummary | null;
}

/** One worker row for the settings table. */
export interface BotWorker {
  id: string;
  host: string;
  port: number;
  user: string;
  os: string;
  harnesses: string[];
  status: string;
  lastSeenAt: number | null;
}

/** One harness's answer in a health probe (`src/bots/health.ts`). */
export interface BotHarnessProbe {
  harness: string;
  present: boolean;
  version: string | null;
}

/** A worker health probe's verdict. */
export interface BotWorkerProbe {
  workerId: string;
  status: string;
  nodePresent: boolean;
  nodeVersion: string | null;
  harnesses: BotHarnessProbe[];
  checkedAt: number;
  elapsedMs: number;
  timedOut: boolean;
  error?: string;
}

/** The bot's newest IM transcript, for the panel beside the board. */
export interface BotChatRef {
  sessionId: string;
  channel: string;
  chatId: string | null;
  title: string | null;
  updatedAt: number;
}

/** One page of a job's output (`GET /api/bots/jobs/:id/output`). */
export interface BotOutputPage {
  text: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  eof: boolean;
}

/**
 * A `bots.job.updated` WebSocket frame (§16.7).
 *
 * The server formats `text` for whatever channel the job came from; the UI only
 * strips the header line, so it never has to understand the server's locale.
 */
export interface BotJobEvent {
  jobId: string;
  phase: 'progress' | 'final';
  text: string;
  /** Epoch ms of the message. */
  timestamp: number;
}

/** `GET /api/bots` — the overview grid, and the layer's on/off answer (§17.1). */
export interface BotsOverviewPayload {
  enabled: boolean;
  /**
   * Whether `config.yaml` has a `bots:` section at all.
   *
   * §17.1 keeps the WebUI entry point while the layer is configured but off
   * (empty state + how to enable) and removes it while the section is absent, so
   * `enabled: false` alone cannot decide what the shell renders.
   */
  configured: boolean;
  bots: BotOverview[];
}

/** `GET /api/bots/:botId` — one bot's board (§16.3). */
export interface BotBoardPayload {
  enabled: boolean;
  bot: BotOverview | null;
  running: BotJobSummary[];
  needsApproval: BotJobSummary[];
  recent: BotJobSummary[];
}

/** `GET /api/bots/:botId/jobs` — one page of a bot's job history. */
export interface BotJobsPayload {
  enabled: boolean;
  jobs: BotJobSummary[];
  hasMore: boolean;
}

/** `GET /api/bots/jobs/:jobId` — the detail page's job. */
export interface BotJobPayload {
  enabled: boolean;
  job: BotJobDetail | null;
  botId: string;
}
