/**
 * Running activity strip — what the agent is doing, right now.
 *
 * Replaces the old boolean "thinking…" row, which could only describe the first
 * seconds of a turn: it was switched off by the first text token and never came
 * back, so the two long silent windows of a real turn — a tool executing, and
 * the gap between a tool result and the next answer token — rendered as a
 * conversation that had stopped. The strip is driven by the server's `phase`
 * events and ticks its own clock, so it moves even when no event arrives for a
 * minute (a 90s `bash` call shows a climbing timer rather than nothing).
 *
 * Its body is a single ordered timeline — reasoning run, tool call, reasoning
 * run, tool call — because that is what the turn did. Two separate lanes (all
 * thinking above, all calls below) misread a model that reasoned *about* a tool
 * result as one that thought once and then ran everything. Reasoning is
 * live-only content: it never joins the answer and is never persisted, so the
 * settled summary keeps the order but only the durations.
 *
 * The strip is the composer's top section (see `ActivityDock`), not a row of the
 * transcript: a long turn builds dozens of steps, and rendered in the flow it
 * grew without bound and pushed the input off the screen. As the top of the
 * input box its body is capped and scrollable, so the newest step is always one
 * line from the input and the rest of the turn is a scroll away instead of on
 * top of it.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReactNode, RefObject } from 'react';
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  Scale,
  Wrench,
  XCircle,
  Zap,
} from 'lucide-react';
import type { ActivityEntry, ChatActivity } from '../../state/chat-stream-store';
import { describeCurrentStep } from '../../state/activity-step';
import { cn } from '../../lib/utils';
import type { ToolCall, TurnTrace } from '../../types/session';
import { describeToolCall, formatToolDuration } from '../../utils/toolLabel';
import ToolCallCard from './ToolCallCard';
import { useNavigate } from 'react-router-dom';

/** Clock refresh period. Timers, not events, are what prove a turn is alive. */
const TICK_MS = 1000;

/**
 * Reasoning characters rendered per run. A verbose reasoner can produce tens of
 * kilobytes in one round; the strip shows the tail (what is being thought now),
 * and keeping the whole string in the DOM would re-render all of it 20 times a
 * second for a viewport that shows twelve lines.
 */
const REASONING_TAIL_CHARS = 4000;

/** Distance from the bottom (px) still counted as "following the stream". */
const FOLLOW_THRESHOLD_PX = 24;

/** `mm:ss` for the live clocks — stable width, no jitter. */
function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Sub-second durations are common and matter: a fast model rounds to "0 秒",
 * which reads as if nothing happened. Anything under a second is reported in
 * milliseconds instead, on every surface (header, expanded steps, live run).
 */
function formatDuration(
  ms: number,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (!Number.isFinite(ms) || ms <= 0) return t('chat.trace.durationMs', { ms: 0 });
  if (ms < 1000) return t('chat.trace.durationMs', { ms: Math.round(ms) });
  return t('chat.trace.durationS', { seconds: Math.round(ms / 1000) });
}

/** Tail-limited reasoning text: the newest thought is the one worth the pixels. */
function reasoningTail(text: string): string {
  return text.length > REASONING_TAIL_CHARS ? `…${text.slice(-REASONING_TAIL_CHARS)}` : text;
}

interface ToolRowProps {
  toolCall: ToolCall;
  label: string;
  /** Epoch ms the call started (live rows tick their own clock). */
  startedAt: number;
  /** `now` from the ticking parent; ignored for a finished call. */
  now: number;
  /** Measured duration, preferred over `now - startedAt`. */
  durationMs?: number;
  progress?: string;
  /** The row expands into the call's parameters/output (one click, no header). */
  expandable?: boolean;
}

/**
 * One tool call as a single line.
 *
 * History and the live strip share this row so the same work looks the same
 * before and after a reload — only the duration source differs (a live row
 * derives it from the ticking clock, a settled one reads the measured value).
 */
function ToolRow({
  toolCall,
  label,
  startedAt,
  now,
  durationMs,
  progress,
  expandable,
}: ToolRowProps) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const running = toolCall.status === 'running';
  // A live row ticks from its start; a settled row reads the measured duration.
  // `startedAt > 0` guards the settled case: a row without a measured duration
  // and without a start time must show no clock at all, not `now - 0`.
  const elapsed =
    durationMs ?? (running && startedAt > 0 ? Math.max(0, now - startedAt) : undefined);

  const statusIcon = running ? (
    <Loader2 size={12} className="shrink-0 animate-spin text-warning" />
  ) : toolCall.status === 'error' ? (
    <XCircle size={12} className="shrink-0 text-danger" />
  ) : (
    <CheckCircle2 size={12} className="shrink-0 text-success" />
  );

  const content = (
    <>
      <Wrench size={11} className="shrink-0 text-neutral-400 dark:text-neutral-500" />
      <span className="shrink-0 font-medium text-neutral-700 dark:text-neutral-200">
        {toolCall.name}
      </span>
      {label && (
        <span className="min-w-0 truncate text-neutral-500 dark:text-neutral-400">{label}</span>
      )}
      {elapsed !== undefined && (
        <span className="ml-auto shrink-0 tabular-nums text-neutral-400 dark:text-neutral-500">
          {formatToolDuration(elapsed)}
        </span>
      )}
      {statusIcon}
      {expandable &&
        (open ? (
          <ChevronDown size={12} className="shrink-0" />
        ) : (
          <ChevronRight size={12} className="shrink-0" />
        ))}
    </>
  );

  return (
    <div>
      {/* `no-min-tap` is the actual fix here, not the padding: the global
          `@media (max-width: 639px)` touch-target rule floors every <button> at
          34px, so on a phone this one-line row (16px of text) was a 34px box
          with its label floating in the middle — two steps read as ~18px of
          whitespace apart however small the gap between them. Opting the row
          out of the touch floor is what the class exists for (a compact
          control in a dense list), and the row is still a full-width target.
          The gap and padding above it are the second half of the rhythm. */}
      {expandable ? (
        <button
          onClick={() => setOpen((v) => !v)}
          title={t('chat.trace.details')}
          aria-expanded={open}
          className="no-min-tap flex w-full items-center gap-2 rounded-md px-1 py-0.5 text-left text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800/60 transition-colors"
        >
          {content}
        </button>
      ) : (
        <div className="flex items-center gap-2 px-1 py-0.5 text-xs text-neutral-600 dark:text-neutral-300">
          {content}
        </div>
      )}
      {/* Newest progress line — the row's ticker, not its log. */}
      {progress && running && (
        <div className="ml-5 truncate px-1 text-[11px] text-neutral-400 dark:text-neutral-500">
          {progress}
        </div>
      )}
      {expandable && open && (
        <div className="mt-0.5 sm:mt-1">
          <ToolCallCard toolCall={toolCall} bodyOnly />
        </div>
      )}
    </div>
  );
}

interface ActivityTraceProps {
  activity: ChatActivity;
  /**
   * Start expanded (`expand_work_trace`). Only the *initial* state: the user can
   * open or close the strip at any time, and the turn's end always folds the
   * work into the collapsed summary row.
   */
  defaultExpanded?: boolean;
  /**
   * Another card (the L0 task strip) sits directly above this one: drop the top
   * rounding and border so the two read as one box instead of two stacked ones.
   */
  flushTop?: boolean;
}

export default function ActivityTrace({
  activity,
  defaultExpanded = true,
  flushTop = false,
}: ActivityTraceProps) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(defaultExpanded);
  // The switch is a live setting now: saving it in Settings must reach a strip
  // that is already mounted (the value used to be read once per view, so a
  // switched-off setting kept expanding until the page was reloaded).
  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded]);
  const [now, setNow] = useState(() => Date.now());
  // Sticky-bottom inside the reasoning box: the user reading further up must
  // not be yanked down by every token, the same rule the chat list follows.
  const reasoningRef = useRef<HTMLDivElement | null>(null);
  const followingRef = useRef(true);
  // Same rule one level out, for the capped body: a new step appends below the
  // fold, so a reader parked at the bottom follows it, and one who scrolled up
  // inside the card keeps their position.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const bodyFollowingRef = useRef(true);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const entries: ActivityEntry[] = activity.entries ?? [];
  const lastEntry = entries[entries.length - 1];
  // The body follows its own growth: a new row, or another token of the run
  // being written.
  const bodySignal = `${entries.length}:${lastEntry?.kind === 'reasoning' ? lastEntry.text.length : 0}`;
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !bodyFollowingRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [bodySignal]);
  // The run still being written is the last one, and only while the strip says
  // the model is thinking — a tool in between closes it.
  const activeReasoningKey =
    lastEntry?.kind === 'reasoning' && activity.phase === 'reasoning' ? lastEntry.startedAt : null;
  const tailLength = lastEntry?.kind === 'reasoning' ? lastEntry.text.length : 0;

  useEffect(() => {
    const el = reasoningRef.current;
    if (!el || !followingRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [tailLength]);

  const onReasoningScroll = () => {
    const el = reasoningRef.current;
    if (!el) return;
    followingRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
  };

  // Re-opening the card is a request for the live end of the timeline, so the
  // follow is restored rather than inherited from a scroll the user made while
  // it was folded.
  useEffect(() => {
    bodyFollowingRef.current = true;
    const el = bodyRef.current;
    if (!el || !expanded) return;
    el.scrollTop = el.scrollHeight;
  }, [expanded]);

  const onBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    bodyFollowingRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
  };

  const phaseLabel =
    activity.phase === 'tool'
      ? t('chat.activity.phaseTool')
      : activity.phase === 'composing'
        ? t('chat.activity.phaseComposing')
        : activity.phase === 'awaiting_user'
          ? t('chat.activity.phaseAwaiting')
          : activity.phase === 'judging'
            ? t('chat.activity.phaseJudge')
            : t('chat.activity.phaseReasoning');

  // The total clock is what a user actually judges ("this has been running for
  // two minutes"), so it comes from the turn start, not the phase start.
  const totalElapsed = now - (activity.turnStartedAt || activity.since);
  // The single "running X" line covers a tool between the server's phase event
  // and its call event — the only window where a tool exists without a row.
  const showCurrentTool = activity.phase === 'tool' && entries.length === 0 && !!activity.toolName;
  // The judge's own call has a phase but no row yet (the row arrives with its
  // verdict) — same window as a tool's, same reason to spell it out.
  const showCurrentJudge = activity.phase === 'judging';
  const hasBody =
    showCurrentTool || showCurrentJudge || activity.phase === 'awaiting_user' || entries.length > 0;

  /**
   * What the agent is doing right now, for the card's one-line header — in both
   * states.
   *
   * The header used to name the newest step only when the card was folded, and
   * fall back to the phase label (`思考中` / `判官决策中`) once expanded. That gave
   * the same turn two different headlines depending on a click, and the expanded
   * one was the less informative of the two: the tool that is actually holding
   * the turn up was named only while the card was collapsed. The header now
   * always answers "what is it doing?", and the phase label is only the fallback
   * for the windows where no step is current yet (cold start, a finished call
   * whose result the model is now thinking about).
   *
   * Tool, skill and judge only: a reasoning step is already covered by the phase
   * label, and repeating "thinking" twice costs the width the tool label needs.
   */
  // Decided outside the component (see `activity-step.ts`): the running call
  // wins over everything appended after it, and a tool phase without a usable
  // newest row still names its tool instead of falling back to "调用工具".
  const currentStep = describeCurrentStep(activity);

  return (
    <div
      className={cn(
        'overflow-hidden border-x border-neutral-300 bg-white dark:border-neutral-800 dark:bg-neutral-900',
        flushTop ? 'rounded-t-none border-t-0' : 'rounded-t-xl border-t',
      )}
    >
      <button
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-sm text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800/60 transition-colors"
        aria-expanded={expanded}
      >
        {/* The spinner *inside* the card, not in an avatar beside it: an outer
            circle indented the card's left border away from the composer's, so
            the two boxes did not share a column. With it in the header the card
            is exactly as wide as the input box and one spinner is the whole
            liveness signal (the pulsing dot it replaced was there because the
            avatar already spun). */}
        <Loader2 size={13} className="shrink-0 animate-spin text-blue-500 dark:text-blue-400" />
        <span className="shrink-0 font-medium">{t('chat.activity.running')}</span>
        {/* The header names the newest step in both states — expanding the card
            must not cost the user the headline (see `currentStep`). Folded it is
            the whole answer to "is it doing anything?" in one line
            (`运行中 · web_search 2026成都…`); expanded it is the quickest read of a
            timeline that may be scrolled out of view. `expandWorkTrace: false`
            lands on the folded rendering too. */}
        {currentStep ? (
          <span className="flex min-w-0 items-center gap-1 text-xs text-neutral-500 dark:text-neutral-400">
            <span className="shrink-0">·</span>
            {currentStep.kind === 'skill' ? (
              <Zap size={11} className="shrink-0 text-amber-500 dark:text-amber-400" />
            ) : currentStep.kind === 'judge' ? (
              <Scale size={11} className="shrink-0 text-violet-500 dark:text-violet-400" />
            ) : (
              <Wrench size={11} className="shrink-0 text-neutral-400 dark:text-neutral-500" />
            )}
            <span className="shrink-0 font-medium text-neutral-700 dark:text-neutral-200">
              {currentStep.kind === 'judge'
                ? t('chat.activity.judgeRunning', { name: currentStep.pointId })
                : currentStep.title}
            </span>
            {currentStep.kind === 'tool' && currentStep.label && (
              <span className="min-w-0 truncate">{currentStep.label}</span>
            )}
          </span>
        ) : (
          <>
            <span className="shrink-0 text-neutral-500 dark:text-neutral-400">· {phaseLabel}</span>
            {activity.round > 0 && (
              <span className="hidden sm:inline text-xs text-neutral-400 dark:text-neutral-500">
                · {t('chat.activity.round', { round: activity.round })}
              </span>
            )}
          </>
        )}
        <span className="ml-auto shrink-0 tabular-nums text-xs text-neutral-500 dark:text-neutral-400">
          {formatClock(totalElapsed)}
        </span>
        {/* `shrink-0`: the header's flexible child is the step label (it
            truncates), so without this the fold arrow took its share of the
            negative free space and a long `bash` command squeezed 14px of
            chevron down to a few — the arrow shrank with the command length
            instead of staying one size in every state. */}
        {expanded ? (
          <ChevronDown size={14} className="shrink-0" />
        ) : (
          <ChevronRight size={14} className="shrink-0" />
        )}
      </button>

      {expanded && hasBody && (
        /* Capped at a slice of the viewport, with a pixel ceiling for tall
           desktop windows: an unfolded turn can have fifty steps, and an
           uncapped body grew past the top of the screen and pushed the
           composer off it. The cap is deliberately short — the dock is a glance
           at the running turn, not a transcript: a few steps, the rest one
           scroll away. The body scrolls rather than the card growing, so the
           header (clock, fold toggle) never moves. */
        <div
          ref={bodyRef}
          onScroll={onBodyScroll}
          className="max-h-[min(30dvh,11rem)] overflow-y-auto overscroll-contain border-t border-neutral-200 dark:border-neutral-800 px-3 py-2 space-y-1 sm:space-y-2"
        >
          {showCurrentTool && (
            <div className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
              <Wrench size={13} className="shrink-0 text-neutral-500 dark:text-neutral-400" />
              <span className="truncate">
                {t('chat.activity.toolRunning', { name: activity.toolName })}
              </span>
              <Loader2 size={12} className="shrink-0 animate-spin text-warning" />
            </div>
          )}
          {showCurrentJudge && (
            <div className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
              <Scale size={13} className="shrink-0 text-violet-500 dark:text-violet-400" />
              <span className="min-w-0 truncate">
                {t('chat.activity.judgeRunning', { name: activity.judgePoint ?? '' })}
              </span>
              <Loader2 size={12} className="shrink-0 animate-spin text-warning" />
            </div>
          )}
          {activity.phase === 'awaiting_user' && (
            <div className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('chat.activity.awaitingHint')}
            </div>
          )}
          {entries.map((entry) =>
            entry.kind === 'skill' ? (
              <SkillRow key={`k-${entry.startedAt}-${entry.name}`} name={entry.name} />
            ) : entry.kind === 'reasoning' ? (
              <ReasoningRun
                key={`r-${entry.startedAt}`}
                text={entry.text}
                elapsedMs={entry.lastAt - entry.startedAt}
                active={entry.startedAt === activeReasoningKey}
                bodyRef={entry.startedAt === activeReasoningKey ? reasoningRef : undefined}
                onScroll={entry.startedAt === activeReasoningKey ? onReasoningScroll : undefined}
              />
            ) : entry.kind === 'judge' ? (
              <JudgeRow
                key={`j-${entry.startedAt}-${entry.pointId}`}
                pointId={entry.pointId}
                action={entry.action}
                source={entry.source}
                fallbackReason={entry.fallbackReason}
                durationMs={entry.durationMs}
                startedAt={entry.startedAt}
                now={now}
              />
            ) : (
              <ToolRow
                key={entry.tool.call.id}
                toolCall={entry.tool.call}
                label={describeToolCall(entry.tool.call.name, entry.tool.call.arguments)}
                startedAt={entry.tool.startedAt}
                now={now}
                durationMs={entry.tool.durationMs}
                progress={entry.tool.progress}
                expandable
              />
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** One skill activation as a timeline step (live strip and settled summary). */
function SkillRow({ name }: { name: string }) {
  return (
    <div className="flex items-center gap-1.5 px-1 text-xs text-neutral-500 dark:text-neutral-400">
      <Zap size={11} className="shrink-0 text-amber-500 dark:text-amber-400" />
      <span className="min-w-0 truncate">{name}</span>
    </div>
  );
}

/**
 * One judge-kernel decision, live or replayed.
 *
 * The judge is work the turn waits on (a blocking classify, up to
 * `judge.timeoutMs`), so it is a row of the timeline rather than invisible
 * overhead: without it a `tool.risk` gate that took four seconds reads as a
 * tool that hung. The row names the decision point, what was applied and how
 * long it took; the full answers (every question, the raw verdict) live in the
 * dashboard ledger, which is the only surface with room for them.
 */
function JudgeRow({
  pointId,
  action,
  source,
  fallbackReason,
  durationMs,
  startedAt,
  now,
  sessionId,
}: {
  pointId: string;
  action?: string;
  source?: 'judge' | 'fallback';
  fallbackReason?: string;
  durationMs?: number;
  /** Live rows only: derive the elapsed time from the clock until it ends. */
  startedAt?: number;
  now?: number;
  /** Settled rows: the conversation to open the ledger for (see JudgeLedger). */
  sessionId?: string;
}) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const elapsed = durationMs ?? (startedAt && now ? Math.max(0, now - startedAt) : undefined);
  const fellBack = source === 'fallback';
  // The row is one line by design; the questions, raw answers and outcome live
  // in the dashboard ledger, so the row is the door to them.
  const openLedger = sessionId
    ? () => navigate(`/dashboard?session=${encodeURIComponent(sessionId)}`)
    : undefined;
  const Wrapper = openLedger ? 'button' : 'div';
  return (
    <Wrapper
      {...(openLedger
        ? {
            onClick: () => {
              void openLedger();
            },
            title: t('chat.trace.judgeLedger'),
            className:
              'no-min-tap flex w-full items-center gap-1.5 px-1 py-0.5 text-left text-xs text-neutral-500 hover:text-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200',
          }
        : {
            className:
              'flex items-center gap-1.5 px-1 py-0.5 text-xs text-neutral-500 dark:text-neutral-400',
          })}
    >
      <Scale
        size={11}
        className={`shrink-0 ${fellBack ? 'text-neutral-400 dark:text-neutral-500' : 'text-violet-500 dark:text-violet-400'}`}
      />
      <span className="min-w-0 truncate">
        {fellBack && fallbackReason
          ? t('chat.trace.judgeFallback', { name: pointId, reason: fallbackReason })
          : pointId}
        {action && !fellBack && (
          <span className="ml-1 text-neutral-400 dark:text-neutral-500">→ {action}</span>
        )}
      </span>
      {elapsed !== undefined && elapsed > 0 && (
        <span className="ml-auto shrink-0 tabular-nums">{formatToolDuration(elapsed)}</span>
      )}
    </Wrapper>
  );
}

/**
 * One reasoning run of the turn: the thinking between two tool calls.
 *
 * The label is the same shape as the settled summary's ("思考 N 秒") so the
 * live view and the reloaded history describe the turn in the same language;
 * the text below it is live-only and disappears with the strip.
 */
function ReasoningRun({
  text,
  elapsedMs,
  active,
  bodyRef,
  onScroll,
}: {
  text: string;
  elapsedMs: number;
  /** Still being written — the clock has not stopped yet. */
  active: boolean;
  bodyRef?: RefObject<HTMLDivElement | null>;
  onScroll?: () => void;
}) {
  const { t } = useTranslation('common');
  return (
    <div>
      <div className="mb-0.5 flex items-center gap-1 text-xs font-medium text-neutral-400 dark:text-neutral-500 sm:mb-1">
        <Brain size={12} />
        {t('chat.activity.reasoningTitle')}
        {(active || elapsedMs > 0) && (
          <span className="tabular-nums">
            · {formatDuration(elapsedMs, t)}
            {active ? '…' : ''}
          </span>
        )}
      </div>
      <div
        ref={bodyRef}
        onScroll={onScroll}
        className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-neutral-500 dark:text-neutral-400"
      >
        {reasoningTail(text)}
      </div>
    </div>
  );
}

/**
 * Collapsed one-line summary of a settled turn, expandable into its ordered
 * steps: the plan the model wrote, the skill it activated, then thinking runs
 * and tool calls interleaved exactly as they happened.
 *
 * Only counts, order and durations survive a turn: the reasoning text is
 * live-only, and tool details live in `tool_runs`. What a reader of history
 * actually asks is "how much work went into this answer" — so it is one line by
 * default, with the whole timeline one click away instead of every call
 * unfolded in the transcript. Each step opens its own parameters/output in
 * place (one click, no intermediate header).
 */
export function TraceSummaryLine({
  trace,
  tools,
  skills,
  plan,
  sessionId,
}: {
  trace: TurnTrace;
  /** The message's tool calls; joined to `trace.steps` by call id. */
  tools?: ToolCall[];
  /** Skill names activated for the turn (folded into the timeline). */
  skills?: string[];
  /** The model's plan block, already rendered (markdown lives in the bubble). */
  plan?: ReactNode;
  /** Conversation id, so a judge step can open its decisions in the ledger. */
  sessionId?: string;
}) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(false);
  const rows = tools ?? [];
  const byId = new Map(rows.map((toolCall) => [toolCall.id, toolCall]));
  const skillRows = skills ?? [];

  const parts: string[] = [];
  if (typeof trace.reasoningMs === 'number' && trace.reasoningMs > 0) {
    parts.push(t('chat.trace.thinkingOf', { duration: formatDuration(trace.reasoningMs, t) }));
  }
  if (typeof trace.judgeCount === 'number' && trace.judgeCount > 0) {
    parts.push(t('chat.trace.judges', { n: trace.judgeCount }));
  }
  if (typeof trace.toolCount === 'number' && trace.toolCount > 0) {
    // `n`, not `count`: i18next would route `count` through plural rules and
    // this module has no plural keys (the project writes wording that does not
    // inflect instead).
    parts.push(t('chat.trace.tools', { n: trace.toolCount }));
  }
  if (typeof trace.elapsedMs === 'number' && trace.elapsedMs > 0) {
    parts.push(t('chat.trace.elapsedOf', { duration: formatDuration(trace.elapsedMs, t) }));
  }
  const steps = Array.isArray(trace.steps) ? trace.steps : [];
  const hasSteps = steps.length > 0;
  // The steps ARE the body. A turn whose work was a judge decision and one
  // thinking run has no plan, no skills and no tool calls — reading `hasBody`
  // off those three alone folded `思考 1 毫秒 · 判官 1 次` into a dead line with no
  // way to open the timeline that explains it.
  const hasBody = hasSteps || !!plan || skillRows.length > 0 || rows.length > 0;
  if (parts.length === 0 && !hasBody) return null;

  return (
    <div className="mb-1">
      <button
        onClick={() => hasBody && setExpanded((v) => !v)}
        disabled={!hasBody}
        aria-expanded={hasBody ? expanded : undefined}
        title={hasBody ? t('chat.trace.details') : undefined}
        className={`flex max-w-full items-center gap-1.5 px-1 text-xs text-neutral-500 dark:text-neutral-400 ${
          hasBody ? 'hover:text-neutral-700 dark:hover:text-neutral-200' : ''
        }`}
      >
        <Brain size={12} className="shrink-0" />
        <span className="min-w-0 truncate">
          {parts.length > 0 ? parts.join(' · ') : t('chat.trace.details')}
        </span>
        {hasBody &&
          (expanded ? (
            <ChevronDown size={12} className="shrink-0" />
          ) : (
            <ChevronRight size={12} className="shrink-0" />
          ))}
      </button>
      {expanded && hasBody && (
        <div className="trace-timeline mt-0.5 space-y-1 border-l border-neutral-200 dark:border-neutral-800 pl-2 ml-1.5 sm:mt-1 sm:space-y-1.5">
          {plan && (
            <div className="markdown-content text-xs text-neutral-500 dark:text-neutral-400">
              {plan}
            </div>
          )}
          {skillRows.map((name) => (
            <SkillRow key={`skill-${name}`} name={name} />
          ))}
          {hasSteps
            ? steps.map((step, i) =>
                step.type === 'judge' ? (
                  <JudgeRow
                    key={`j-${i}`}
                    pointId={step.id}
                    action={step.action}
                    source={step.source}
                    fallbackReason={step.fallbackReason}
                    durationMs={step.ms}
                    sessionId={sessionId}
                  />
                ) : step.type === 'thinking' ? (
                  <div
                    key={`t-${i}`}
                    className="flex items-center gap-1 px-1 text-xs text-neutral-400 dark:text-neutral-500"
                  >
                    <Brain size={11} className="shrink-0" />
                    <span className="tabular-nums">
                      {t('chat.trace.thinkingOf', { duration: formatDuration(step.ms, t) })}
                    </span>
                  </div>
                ) : (
                  <ToolStep key={`s-${i}`} toolCall={byId.get(step.id)} name={step.name} />
                ),
              )
            : rows.map((toolCall) => (
                <ToolRow
                  key={toolCall.id}
                  toolCall={toolCall}
                  label={describeToolCall(toolCall.name, toolCall.arguments)}
                  startedAt={0}
                  now={0}
                  durationMs={toolCall.durationMs}
                  expandable
                />
              ))}
        </div>
      )}
    </div>
  );
}

/**
 * One tool step of the settled timeline. A step whose call is missing (a
 * partial write, or metadata pruned by an older build) still renders its name
 * instead of vanishing from the count — the summary said how many ran.
 */
function ToolStep({ toolCall, name }: { toolCall?: ToolCall; name?: string }) {
  const { t } = useTranslation('common');
  if (!toolCall) {
    return (
      <div className="flex items-center gap-1 px-1 text-xs text-neutral-400 dark:text-neutral-500">
        <Wrench size={11} className="shrink-0" />
        <span>
          {name ? t('chat.trace.toolMissingNamed', { name }) : t('chat.trace.toolMissing')}
        </span>
      </div>
    );
  }
  return (
    <ToolRow
      toolCall={toolCall}
      label={describeToolCall(toolCall.name, toolCall.arguments)}
      startedAt={0}
      now={0}
      durationMs={toolCall.durationMs}
      expandable
    />
  );
}
