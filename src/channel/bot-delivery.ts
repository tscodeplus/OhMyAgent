/**
 * Job-update delivery — what one job update looks like on its channel, and
 * whether that channel may be spoken to at all (MyDocs/BOT_FEATURE_PLAN.md §8).
 *
 * A worker job reports progress and completion into the chat that dispatched it,
 * but the channels do not agree on how such a message is addressed:
 *
 *  - **QQ's bot API** distinguishes a **passive reply** — it carries the `msg_id`
 *    of the message that opened the window (5 minutes, 5 messages) and costs no
 *    quota — from a **proactive message**, which spends daily quota. So the
 *    trigger message id travels with the update, and only on channels that have
 *    that concept: handing a `triggerMsgId` to Feishu or the WebUI would be a
 *    second, invented meaning for an id they cannot use.
 *  - **every other channel** is addressed by chat id alone and pushes freely, so
 *    an update is always `active` there.
 *
 * The downgrade §8 asks for is exactly one rule: while QQ's window is open the
 * job answers inside it (passive); once it has closed, progress stays silent —
 * speaking there would spend quota on a line nobody asked for — and the job's one
 * completion summary goes out as a single active message. That is the whole
 * policy: **summarise once, then stay silent.** No retry, no second summary.
 *
 * The window's message count is the one piece of accounting this file cannot do
 * (`decideJobUpdateMode` is a pure function of one update): the bot runtime's
 * per-job sink counts the passive sends and stops progress at
 * {@link PASSIVE_PROGRESS_MAX_MESSAGES}, so the fifth message — the completion —
 * still fits.
 *
 * Throttling is *not* here: the plane already emits at most one `running` update
 * per job per 3 s (§16.4), and re-timing an already-throttled stream would only
 * add a second clock that can disagree with the first.
 */

import type { Logger } from 'pino';
import type { StageSegment } from '../bots/types.js';
import type { WorkerJobStatus } from '../memory/repositories/worker-job-repository.js';
import { i18n } from '../i18n/index.js';
import { formatElapsed } from './reply-dispatcher-base.js';
import { baseChannel } from './channel-accounts.js';

/**
 * QQ's passive-reply window (§8): 5 minutes from the message that opened it.
 *
 * Measured from the dispatch, which is at or after that message — the window is
 * therefore never assumed to be open longer than it really is.
 */
export const PASSIVE_WINDOW_MS = 5 * 60_000;

/**
 * What one channel's bot API can do with a job message (§18).
 *
 * The three facts every delivery decision reads, in one place instead of as
 * scattered `channel === 'qq'` checks:
 *
 *  - `canEdit`   — the same message can be updated in place (the WebUI, and the
 *    IM channels that speak a card API).
 *  - `canProactive` — it may send with no inbound message to reply to. WeChat
 *    cannot: a result that misses its reply window has to wait for the next
 *    inbound message, which is exactly what the result queue is for.
 *  - `passiveWindowMs` — how long an inbound message keeps a reply window open.
 *    Absent means the channel has no such concept and every send is active.
 */
export interface ChannelCapability {
  canEdit: boolean;
  canProactive: boolean;
  passiveWindowMs?: number;
  /**
   * The channel renders markdown in the job-update message it sends (QQ's
   * msg_type 2, WeChat's client-side renderer, Telegram's HTML parse mode,
   * Feishu's card markdown element), so the formatter may style the text it
   * builds. A channel that only sends literal text would show the asterisks -
   * it asks this before styling anything.
   */
  rendersMarkdown?: boolean;
}

/**
 * Per-channel capabilities (§18's matrix).
 *
 * A channel id missing here gets {@link DEFAULT_CHANNEL_CAPABILITY}: text-only,
 * able to push, no window. That is the old behaviour for every channel this
 * table has not been taught about yet, so adding one is an entry, not a branch.
 */
export const CHANNEL_CAPABILITIES: Readonly<Record<string, ChannelCapability>> = {
  qq: {
    canEdit: false,
    canProactive: true,
    passiveWindowMs: PASSIVE_WINDOW_MS,
    rendersMarkdown: true,
  },
  // A WeChat official account only answers the user's last message; there is no
  // proactive push. A result that cannot answer it is queued (§18).
  wechat: { canEdit: false, canProactive: false, rendersMarkdown: true },
  telegram: { canEdit: true, canProactive: true, rendersMarkdown: true },
  feishu: { canEdit: true, canProactive: true, rendersMarkdown: true },
  webui: { canEdit: true, canProactive: true },
};

const DEFAULT_CHANNEL_CAPABILITY: ChannelCapability = {
  canEdit: false,
  canProactive: true,
};

/** Capabilities for one channel id, with the conservative default for unknowns. */
export function channelCapability(channel: string): ChannelCapability {
  return (
    CHANNEL_CAPABILITIES[channel] ??
    CHANNEL_CAPABILITIES[baseChannel(channel)] ??
    DEFAULT_CHANNEL_CAPABILITY
  );
}

/**
 * Channels whose bot API answers inside a window opened by the triggering
 * message. Everything else is addressed by chat id alone.
 */
export const PASSIVE_REPLY_CHANNELS: readonly string[] = Object.freeze(
  Object.entries(CHANNEL_CAPABILITIES)
    .filter(([, capability]) => capability.passiveWindowMs !== undefined)
    .map(([channel]) => channel),
);

/**
 * How many messages QQ's passive window allows (§8: “5 分钟/5 条”).
 */
export const PASSIVE_WINDOW_MAX_MESSAGES = 5;

/**
 * How many of them a job may spend on progress.
 *
 * One is reserved for the completion summary — the message that carries the
 * result — because a job that filled the window with progress lines would have
 * exactly that message rejected.
 */
export const PASSIVE_PROGRESS_MAX_MESSAGES = PASSIVE_WINDOW_MAX_MESSAGES - 1;

/** Is this the job's last update, or one of the throttled progress lines? */
export type JobUpdatePhase = 'progress' | 'final';

/**
 * The structured half of a job update: the task behind `job_xxx`.
 *
 * `text` stays the human sentence every channel already sends; this view is what
 * a channel that can render more than text (the WebUI's job panel) receives on
 * the same delivery. It is a plain snapshot of the row plus the live progress,
 * never a reference to it: a delivery may outlive the job's live entry.
 */
export interface JobUpdateTaskView {
  /** Human title of the task. */
  title: string;
  /** Head of the chain (the job itself for a fresh dispatch). */
  rootJobId: string;
  /** 1 for a fresh dispatch, parent + 1 for a rerun/continue. */
  round: number;
  /** Set on the completion. */
  status?: WorkerJobStatus;
  elapsedMs: number;
  /** Wall-clock budget resolved at dispatch (v46); absent when the row has none. */
  budgetMs?: number;
  /** Current stage, or null when the harness has not reported one. */
  stage: string | null;
  /** Stages so far, oldest first. */
  stageHistory: StageSegment[];
  /** Ms since the harness last wrote anything. */
  silenceMs?: number;
  /** Characters of output produced so far. */
  outputChars?: number;
  /** Set on the completion; `null` when the harness never exited. */
  exitCode?: number | null;
}

/**
 * How — or whether — to send one update.
 *
 * `skip` exists for one case and is not an error: a passive-window channel whose
 * window has closed, on a progress line. The completion summary is never skipped
 * (it is the one message §8 still promises).
 */
export type JobUpdateMode = 'passive' | 'active' | 'skip';

/** One chat update produced by a job — progress line or completion text. */
export interface JobUpdateInput {
  channel: string;
  chatId: string;
  jobId: string;
  phase: JobUpdatePhase;
  text: string;
  /**
   * The message that started the job (`worker_jobs.trigger_msg`). Present only
   * for a {@link PASSIVE_REPLY_CHANNELS} channel, and only when the dispatch
   * recorded one.
   */
  triggerMsgId?: string | null;
  /** Epoch ms the dispatch was accepted — the passive window's reference. */
  startedAt: number;
  /** Structured task view; channels that only push text ignore it. */
  task?: JobUpdateTaskView;
  /** Test seam; defaults to `Date.now()`. */
  now?: number;
}

/** What a channel client receives: the id survives only where it means something. */
export interface JobUpdateTarget {
  channel: string;
  chatId: string;
  jobId: string;
  phase: JobUpdatePhase;
  /** `passive` = answer inside the window; `active` = a message of its own. */
  mode: 'passive' | 'active';
  text: string;
  triggerMsgId?: string;
  /** The task behind the job, for a channel that renders more than text. */
  task?: JobUpdateTaskView;
}

/** Channel-side sender: one text into one chat, honouring `mode` / `triggerMsgId`. */
export type JobUpdateSender = (target: JobUpdateTarget) => Promise<void>;

/**
 * Whether this channel may be spoken to, and how.
 *
 * A non-window channel is always `active`. A window channel is `passive` while
 * the window is open (and only then may the id travel), and otherwise `skip` for
 * progress / `active` for the completion summary.
 */
export function decideJobUpdateMode(input: {
  channel: string;
  phase: JobUpdatePhase;
  triggerMsgId?: string | null;
  startedAt: number;
  now?: number;
}): JobUpdateMode {
  const windowMs = channelCapability(input.channel).passiveWindowMs;
  if (windowMs === undefined) return 'active';
  const now = input.now ?? Date.now();
  const windowOpen = Boolean(input.triggerMsgId) && now - input.startedAt <= windowMs;
  if (windowOpen) return 'passive';
  return input.phase === 'final' ? 'active' : 'skip';
}

/**
 * The payload for one channel, or `undefined` when this update is to be skipped.
 *
 * Exported because it is the whole channel difference, and a caller (or the
 * WebUI's job panel later) can render exactly what would be sent.
 */
export function buildJobUpdateTarget(input: JobUpdateInput): JobUpdateTarget | undefined {
  const mode = decideJobUpdateMode(input);
  if (mode === 'skip') return undefined;

  const target: JobUpdateTarget = {
    channel: input.channel,
    chatId: input.chatId,
    jobId: input.jobId,
    phase: input.phase,
    mode,
    text: input.text,
  };
  if (mode === 'passive' && input.triggerMsgId) target.triggerMsgId = input.triggerMsgId;
  if (input.task) target.task = input.task;
  return target;
}

/** Per-status icon for the completion card. Prose stays in the locale files. */
const STATUS_ICON: Record<WorkerJobStatus, string> = {
  success: '✅',
  error: '❌',
  timeout: '⌛',
  cancelled: '⛔',
  orphaned: '❔',
  rejected: '🚫',
  queued: '⏳',
  running: '⏳',
};

export interface JobUpdateTextInput {
  jobId: string;
  phase: JobUpdatePhase;
  /** The plane's line: a progress sentence, or the summarised tail on completion. */
  line: string;
  elapsedMs: number;
  /** Set on completion. */
  status?: WorkerJobStatus;
  /** Set on completion; `null` when the harness never exited. */
  exitCode?: number | null;
}

/**
 * The text of one update (§16.4's "status / elapsed / exit code / last lines").
 *
 * Server-side copy, so it goes through the locale files: the same card is read in
 * Chinese and in English, and `tests/i18n/locale-parity` holds the two in step.
 */
export function formatJobUpdateText(input: JobUpdateTextInput): string {
  const elapsed = formatElapsed(input.elapsedMs);
  if (input.phase === 'progress') {
    return i18n.t('bots:update.progress', { id: input.jobId, elapsed, line: input.line });
  }
  return i18n.t('bots:update.finished', {
    icon: STATUS_ICON[input.status ?? 'error'],
    id: input.jobId,
    status: input.status ?? 'error',
    elapsed,
    exit: input.exitCode === null || input.exitCode === undefined ? '—' : input.exitCode,
    lines: input.line.trim() || i18n.t('bots:update.noOutput'),
  });
}

/**
 * The three §18 message shapes for an IM channel: start, milestone, result.
 *
 * Kept apart from {@link formatJobUpdateText} on purpose. That one still feeds
 * the WebUI's task stream and every card client, and §18 does not touch the
 * WebUI; these are only what a text-only IM chat receives.
 */
export function formatJobStartText(input: { jobId: string; title: string }): string {
  return i18n.t('bots:update.start', { id: input.jobId, title: input.title });
}

export function formatJobMilestoneText(input: { stage: string; elapsedMs: number }): string {
  return i18n.t('bots:update.milestone', {
    stage: input.stage,
    elapsed: formatElapsed(input.elapsedMs),
  });
}

export interface JobResultTextInput {
  jobId: string;
  /** The channel renders markdown: the tail label may be emphasised. */
  markdown?: boolean;
  line: string;
  elapsedMs: number;
  status?: WorkerJobStatus;
  exitCode?: number | null;
}

/** The final IM message: status, elapsed, exit code, last lines, job id. */
export function formatJobResultText(input: JobResultTextInput): string {
  const label = i18n.t('bots:update.tailLabel');
  const body = input.line.trim() || i18n.t('bots:update.noOutput');
  return i18n.t('bots:update.result', {
    id: input.jobId,
    status: input.status ?? 'error',
    elapsed: formatElapsed(input.elapsedMs),
    exit: input.exitCode === null || input.exitCode === undefined ? '—' : input.exitCode,
    // Inline code is the one bit of markdown every markdown-rendering channel
    // shows (probed on WeChat: `code` renders, while **bold**, *italic* and
    // fenced blocks do not - a fence comes out as an empty block with the
    // content dumped outside it). Plain channels get the bare label line.
    tail: input.markdown ? `\`${label}\`\n${body}` : `${label}\n${body}`,
  });
}

/** Suffix that marks a result delivered after the fact, from the queue. */
export function formatQueuedResultText(text: string): string {
  return `${text}\n${i18n.t('bots:update.queued')}`;
}

/** A milestone may only report a stage that lasted at least this long (§18). */
export const MILESTONE_MIN_STAGE_MS = 60_000;

/** And at most one every this long, per job. */
export const MILESTONE_MIN_GAP_MS = 3 * 60_000;

/** And at most this many per job: start + milestones + result fits QQ's window. */
export const MILESTONE_MAX_PER_JOB = 3;

export interface MilestoneSelection {
  /**
   * Newest closed stage this call looked at. The caller remembers it so a short
   * stage is not re-examined (and cannot become a milestone later) on every
   * following update.
   */
  consideredStageStartedAt?: number;
  /** Set when every §18 rule allowed this stage to be announced. */
  milestone?: { stage: string; durationMs: number; endedAt: number };
}

/**
 * Pick the next milestone from a job's stage timeline (§18).
 *
 * A milestone is a stage that **ended**, lasted at least a minute, is not one
 * already considered, and arrives at least three minutes after the previous
 * milestone. The cap is checked first so a job that already spent its three
 * milestones stops scanning its history.
 */
export function selectMilestone(input: {
  stageHistory: readonly StageSegment[];
  lastConsideredStageStartedAt?: number;
  milestonesSent: number;
  lastMilestoneEndedAt?: number;
}): MilestoneSelection {
  if (input.milestonesSent >= MILESTONE_MAX_PER_JOB) return {};
  const closed = input.stageHistory.filter((segment) => segment.endedAt !== undefined);
  const latest = closed[closed.length - 1];
  if (!latest?.endedAt) return {};
  if (
    input.lastConsideredStageStartedAt !== undefined &&
    latest.startedAt <= input.lastConsideredStageStartedAt
  ) {
    return {};
  }

  const consideredStageStartedAt = latest.startedAt;
  const durationMs = latest.endedAt - latest.startedAt;
  if (durationMs < MILESTONE_MIN_STAGE_MS) return { consideredStageStartedAt };
  if (
    input.lastMilestoneEndedAt !== undefined &&
    latest.endedAt - input.lastMilestoneEndedAt < MILESTONE_MIN_GAP_MS
  ) {
    return { consideredStageStartedAt };
  }
  return {
    consideredStageStartedAt,
    milestone: { stage: latest.stage, durationMs, endedAt: latest.endedAt },
  };
}

/**
 * A final update that could not reach its chat, kept for the next inbound message.
 *
 * Only ever a result: a progress line or a milestone is worth nothing once it is
 * stale, so the queue refuses them by construction (the sink only calls this on
 * `phase: 'final'`).
 */
export interface UnavailableJobResult {
  jobId: string;
  channel: string;
  chatId: string;
  sessionId?: string | null;
  /** Already formatted result text; the late note is added when it is sent. */
  text: string;
}

/** How the sink hands an undeliverable result to the persistent queue. */
export type JobResultQueueWriter = (result: UnavailableJobResult) => void;

export interface DeliverJobUpdateDeps {
  logger: Logger;
  /**
   * Channel-side sender, built by the bot runtime from the delivery registry every
   * channel already registers into (the same one `JobRunner.deliverNow` reads).
   * Absent while no channel has registered one — and while `bots:` is off, since
   * nothing constructs this path then.
   */
  send?: JobUpdateSender;
}

/**
 * Deliver one job update, or report that it was not delivered.
 *
 * Never throws: a job that finished on the worker must not fail the turn, the
 * tool result, or the row that records it just because a chat message could not
 * be sent (§17.2's error boundary). A `false` return means "not delivered" for
 * any reason — no sender, a skipped update, or a channel that threw.
 */
export async function deliverJobUpdate(
  deps: DeliverJobUpdateDeps,
  input: JobUpdateInput,
): Promise<boolean> {
  const target = buildJobUpdateTarget(input);
  if (!target) {
    deps.logger.debug(
      { jobId: input.jobId, channel: input.channel },
      '[bots] passive window closed — progress update skipped',
    );
    return false;
  }
  if (!deps.send) {
    deps.logger.debug(
      { channel: target.channel, chatId: target.chatId },
      '[bots] no job-update sender registered — update dropped',
    );
    return false;
  }
  try {
    await deps.send(target);
    return true;
  } catch (err) {
    deps.logger.warn(
      { err, channel: target.channel, chatId: target.chatId },
      '[bots] job-update delivery failed',
    );
    return false;
  }
}
