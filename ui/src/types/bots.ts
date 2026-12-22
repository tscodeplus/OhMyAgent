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

/**
 * One stretch of a job spent in one stage, as the server's timeline records it.
 *
 * `endedAt` is absent while the stage is still running (the last segment of a
 * live job), so a renderer must not treat its absence as a zero duration.
 */
export interface StageSegment {
  stage: string;
  /** Epoch ms. */
  startedAt: number;
  /** Epoch ms; absent while this stage is still the current one. */
  endedAt?: number;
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
  /** Human title of the task; `null` on a row that never got one. */
  title: string | null;
  /** The first job of this task's family: every round shares it. */
  rootJobId: string | null;
  /** 1-based round within the family (a first dispatch is round 1). */
  round: number;
  /** Stage timeline, oldest first; the last segment may still be running. */
  stageHistory: StageSegment[];
  /** Wall-clock budget resolved at dispatch; `null` on rows from before v46. */
  timeoutMs: number | null;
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
  /** Served from the running job: the page grows as it writes, offsets are not final. */
  live?: boolean;
}

/**
 * A `bots.job.updated` WebSocket frame (§16.7).
 *
 * The server formats `text` for whatever channel the job came from; the UI only
 * strips the header line, so it never has to understand the server's locale.
 *
 * Everything past `timestamp` is optional on purpose: a tab can outlive the
 * server that pushed the frame (a reload against an older gateway, a replay of a
 * stored frame), and an old frame must still parse into this type. Consumers
 * therefore prefer the structured fields when present and fall back to `text`.
 */
export interface BotJobEvent {
  jobId: string;
  phase: 'progress' | 'final';
  text: string;
  /** Epoch ms of the message. */
  timestamp: number;
  /**
   * The chat that dispatched the job (`webui:<projectId>` for this browser).
   * Present on the frame; absent on a frame from an older gateway.
   */
  chatId?: string;
  /** Human title of the task. */
  title?: string;
  /** The first job of this task's family. */
  rootJobId?: string;
  /** 1-based round within the family. */
  round?: number;
  /** Machine status at the time of the frame (a `BotJobStatus` the server may extend). */
  status?: string;
  /** Wall clock of the job when the frame was sent. */
  elapsedMs?: number;
  /** Wall-clock budget of the job (v46), for an honest elapsed/budget bar. */
  budgetMs?: number;
  /** Current stage, e.g. `tool:bash`; `null` between stages. */
  stage?: string | null;
  /** Stage timeline, oldest first. */
  stageHistory?: StageSegment[];
  /** Time since the last output; the card's "quiet for a while" hint. */
  silenceMs?: number;
  /** Characters of output so far (never the output itself). */
  outputChars?: number;
  exitCode?: number | null;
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
  /** Rounds of this task, newest first (the card follows the family). */
  family?: BotJobSummary[];
}

// ── Editable config (Settings → Bot 实验层) ──
//
// Mirrors `bot-config-routes.ts`. One deliberate exception to the camelCase
// edge: `policy` keeps config.yaml's own snake_case keys, because the form
// edits a handful of them and passes the rest through untouched — renaming
// them here would mean a second mapping table that can drift from the schema.

/** `bots.items[].policy`, exactly as config.yaml spells it. */
export interface BotPolicyConfig {
  deny_tools: string[];
  max_concurrency: number;
  max_jobs_per_hour: number;
  max_wall_clock_ms: number;
  first_output_timeout_ms: number;
  abort_on_auth_failure: boolean;
  wake_on_completion: boolean;
  final_grace_ms: number;
  allow_elevated: boolean;
  max_output_bytes: number;
}

/** One `bots.items[]` entry as the settings form edits it. */
export interface BotConfigView {
  id: string;
  name: string;
  agent: string;
  personaAppend: string;
  channels: Array<{ channel: string; chat: string }>;
  memoryScope: string;
  workers: string[];
  policy: BotPolicyConfig;
}

/** One `workers[]` entry as the settings form edits it. */
export interface WorkerConfigView {
  id: string;
  host: string;
  port: number;
  user: string;
  keyPath: string;
  hostKeyChecking: string;
  os: string;
  runner: string;
  shell: string;
  /** `powershell` | `bash` — the interpreter `exec` scripts run under. */
  execShell: string;
  harnesses: string[];
  workspaceRoots: string[];
  stateDir?: string;
  elevatedRoot?: string;
}

/** `GET /api/bots/config` — the editable sections, defaults filled in. */
export interface BotConfigPayload {
  enabled: boolean;
  configured: boolean;
  bots: BotConfigView[];
  workers: WorkerConfigView[];
  /** New-bot defaults, served by the schema (never copied into the UI). */
  policyDefaults: BotPolicyConfig;
  /** Channel keys the binding form offers (base types + account-scoped keys). */
  channelOptions?: string[];
}

/** Body of a bot create/update. */
export interface BotConfigInput {
  id: string;
  name: string;
  agent: string;
  personaAppend: string;
  channels: Array<{ channel: string; chat: string }>;
  memoryScope: string;
  workers: string[];
  policy: BotPolicyConfig;
}

/** Body of a worker create/update. */
export interface WorkerConfigInput {
  id: string;
  host: string;
  port: number;
  user: string;
  keyPath: string;
  hostKeyChecking: string;
  os: string;
  runner: string;
  shell: string;
  execShell: string;
  harnesses: string[];
  workspaceRoots: string[];
  stateDir?: string;
  elevatedRoot?: string;
}
