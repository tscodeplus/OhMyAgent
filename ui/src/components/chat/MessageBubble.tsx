import React, { useState, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  Bot,
  User,
  Download,
  FileText,
  Info,
  X,
  Zap,
  CornerUpRight,
  ChevronRight,
  Loader2,
} from 'lucide-react';
import type {
  Message,
  MessageSegment,
  ToolCall,
  ChatProviderError,
  TaskAnchor,
} from '../../types/session';
import ToolCallCard from './ToolCallCard';
import ToolCallsGroup from './ToolCallsGroup';
import ApprovalCard, { type ApprovalDecision } from './ApprovalCard';
import UserQuestionCard from './UserQuestionCard';
import HarnessImprovementCard from './HarnessImprovementCard';
import { TraceSummaryLine } from './ActivityTrace';
import { apiRequest, getToken } from '../../utils/api';
import { isElectron, getElectronAPI } from '../../utils/env';
import { useToast } from '../ui/Toast';
import MarkdownCodeBlock from '../ui/MarkdownCodeBlock';
import MarkdownTable from '../ui/MarkdownTable';
import { REMARK_PLUGINS } from '../ui/markdownPlugins';
import { fixCjkEmphasis } from '../../utils/markdownCjk';
import { useTranslation } from 'react-i18next';
import { isChatMediaUrl } from '../../utils/chatMedia';
import { formatGuardDuration } from '../../utils/format-duration';
import { useBotJobEvent } from '../../state/bot-progress';
import JobNoticeCard from './JobNoticeCard';

/** Thinking levels the reasoning dictionary has labels for (anything else renders raw). */
const REASONING_LABELS = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'auto',
]);

interface MessageBubbleProps {
  message: Message;
  /** Read-only transcript (IM inbox): the approval / question / harness cards
   *  are write affordances and are not rendered. */
  readOnly?: boolean;
}

/**
 * Localize well-known English plan-template headers/keywords emitted by the
 * model (the server-side team-mode prompt is English by design, but the
 * `<plan>` block is shown verbatim to the user). Case-insensitive exact /
 * word-boundary matching keeps this deterministic while tolerating model
 * casing drift; unknown wording passes through.
 */
function localizePlanWording(inner: string, tr?: (key: string) => string): string {
  if (!tr) return inner;
  const rules: Array<[RegExp, string, string]> = [
    [
      /^### Subtask Decomposition.*$/im,
      'planBlock.subtaskDecomposition',
      `### ${tr('planBlock.subtaskDecomposition')}`,
    ],
    [
      /^### Parallel Strategy.*$/im,
      'planBlock.parallelStrategy',
      `### ${tr('planBlock.parallelStrategy')}`,
    ],
    [/\bAll-parallel\b/gi, 'planBlock.allParallel', tr('planBlock.allParallel')],
    [/\bSequential\b/gi, 'planBlock.sequential', tr('planBlock.sequential')],
    [/\bMixed\b/gi, 'planBlock.mixed', tr('planBlock.mixed')],
  ];
  let out = inner;
  for (const [re, key, to] of rules) {
    if (to && to !== key) out = out.replace(re, to);
  }
  return out;
}

/** `<plan>` blocks still being written or literally truncated at the tail. */
const PARTIAL_PLAN_TAGS = ['<p', '</p', '<pl', '</pl', '<pla', '</pla', '<plan', '</plan'];

/**
 * Convert <plan>...</plan> tags emitted by the LLM into standard markdown
 * blockquotes so ReactMarkdown can parse them correctly.
 *
 * The <plan> tag is not a known HTML element, so ReactMarkdown treats it as
 * a raw inline tag, which (a) shows the tag text inline instead of on its
 * own line, and (b) suppresses markdown parsing of the content inside it.
 *
 * By converting to blockquote syntax with a header, the plan content renders
 * as a visually-distinct block with full markdown support (headings, lists,
 * code fences, etc.). A settled turn does not use this path: its plan is
 * folded into the work summary (`extractPlans` + `stripPlanBlocks`).
 */
function formatPlanBlocks(content: string, label: string, tr?: (key: string) => string): string {
  if (!content) return content;
  const renderPlan = (inner: string): string => {
    const trimmed = localizePlanWording(inner, tr).trim();
    if (!trimmed) return '';
    const lines = trimmed
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    return `\n\n> 📋 **${label}**\n> \n${lines}\n\n`;
  };

  let out = content.replace(/<plan>([\s\S]*?)<\/plan>/g, (_: string, inner: string) =>
    renderPlan(inner),
  );
  // A plan whose closing tag has not arrived yet (still streaming) must render
  // as a block too — otherwise the opening tag shows up literally, and a
  // closing tag split as `</plan` (final `>` in the next chunk) is shown as
  // text instead of closing the block.
  out = out.replace(/<plan>([\s\S]*)$/, (_: string, inner: string) => renderPlan(inner));
  // Stray/unbalanced closing tags (no opener left) are noise.
  out = out.replace(/<\/plan>/g, '');
  // Dangling partial tag at the very end of a truncated stream: `<pla`, `</pla`…
  for (const prefix of PARTIAL_PLAN_TAGS) {
    if (out.endsWith(prefix)) {
      out = out.slice(0, -prefix.length);
      break;
    }
  }
  return out;
}

/**
 * Pull the model's plan out of an answer, for a turn whose work summary has a
 * place for it: the plan is *process*, not prose, so it belongs with the tool
 * calls in the expandable row instead of in front of the answer.
 *
 * Returns the plan blocks as markdown (localized), one string each.
 */
function extractPlans(content: string, tr?: (key: string) => string): string[] {
  if (!content || !content.includes('<plan>')) return [];
  const plans: string[] = [];
  const take = (inner: string): void => {
    const md = localizePlanWording(inner, tr).trim();
    if (md) plans.push(md);
  };
  const complete = /<plan>([\s\S]*?)<\/plan>/g;
  let match: RegExpExecArray | null;
  while ((match = complete.exec(content)) !== null) take(match[1] ?? '');
  // Still streaming (or truncated): the tail is the plan so far.
  const open = content.search(/<plan>(?![\s\S]*<\/plan>)/);
  if (open >= 0) take(content.slice(open + '<plan>'.length));
  return plans;
}

/** Remove `<plan>` blocks from answer text (a settled turn shows them in the summary). */
function stripPlanBlocks(content: string): string {
  if (!content || !content.includes('<plan>')) return content;
  let out = content.replace(/<plan>[\s\S]*?<\/plan>/g, '');
  out = out.replace(/<plan>[\s\S]*$/, '');
  out = out.replace(/<\/plan>/g, '');
  return out.trim();
}

/** Strip file/image reference markdown from user message content so raw
 *  `[filename](url)` and `![alt](url)` syntax doesn't appear alongside
 *  the download buttons rendered from the `files` array. */
function stripFileRefs(content: string): string {
  // Strip image refs: ![alt](url)
  let cleaned = content.replace(/!\[[^\]]*\]\([^)]+\)/g, '');
  // Strip file link refs: [name](/api/files/serve?path=...) and [name](/dl/...)
  cleaned = cleaned.replace(
    /\[([^\]]+)\]\((\/(?:api\/files\/(?:serve|download)\?[^)\s]+|dl\/[^)\s]+))\)/g,
    '',
  );
  return cleaned.trim();
}

/**
 * Serve endpoints (/api/files/serve, /api/files/download) require the WebUI
 * token; <img>/<a>/<video> requests can't set Authorization headers, so the
 * token rides in the query string (same pattern FilesView downloads use).
 * Applied only at render time — persisted message URLs stay token-free.
 * Non-/api/ URLs (/dl/ signed links, /desktop-bridge-download, absolute
 * http(s)/data:) are left untouched.
 */
function withAuthUrl(url: string): string {
  if (!url.startsWith('/api/files/')) return url;
  const token = getToken();
  if (!token || url.includes('token=')) return url;
  return url.includes('?')
    ? `${url}&token=${encodeURIComponent(token)}`
    : `${url}?token=${encodeURIComponent(token)}`;
}

/**
 * Group consecutive `tool_call` segments so that runs of 2+ are folded
 * together under a single "多轮工具调用" (multi-round tool calls) component,
 * while single tool calls stay as standalone cards. Non-tool segments keep
 * their own slot in the timeline.
 *
 * Whitespace-only text segments between tool calls are treated as transparent
 * (absorbed into the run) — the model often emits a bare "\n\n" between
 * successive tool calls, and that should NOT split the fold. Real text
 * content, however, breaks the run so genuinely separated calls stay apart.
 */
type SegmentRenderGroup =
  { type: 'toolGroup'; toolCalls: ToolCall[] } | { type: 'item'; seg: MessageSegment; i: number };

/** A text segment with no visible content (blank / whitespace only). */
const isWhitespaceText = (seg: MessageSegment): boolean =>
  seg.type === 'text' && !(seg.content && seg.content.trim());

function buildSegmentGroups(segments: MessageSegment[]): SegmentRenderGroup[] {
  const groups: SegmentRenderGroup[] = [];
  let i = 0;
  while (i < segments.length) {
    const seg = segments[i];
    // The loop condition guarantees the index exists; this keeps the compiler
    // agreeing without an assertion.
    if (!seg) break;
    if (seg.type === 'tool_call' && seg.toolCall) {
      const calls: ToolCall[] = [seg.toolCall];
      let j = i + 1;
      // Absorb whitespace-only text between tool calls so runs like
      // [tool_call, "\n\n", tool_call] count as consecutive and fold.
      while (j < segments.length) {
        const nxt = segments[j];
        if (!nxt) break;
        if (nxt.type === 'tool_call' && nxt.toolCall) {
          calls.push(nxt.toolCall);
          j++;
        } else if (isWhitespaceText(nxt)) {
          j++;
        } else {
          break;
        }
      }
      if (calls.length >= 2) {
        groups.push({ type: 'toolGroup', toolCalls: calls });
      } else {
        groups.push({ type: 'item', seg, i });
      }
      i = j;
    } else {
      // Whitespace-only text carries no visible content — drop it so it
      // doesn't leave empty gaps in the timeline.
      if (isWhitespaceText(seg)) {
        i++;
        continue;
      }
      groups.push({ type: 'item', seg, i });
      i++;
    }
  }
  return groups;
}

type RenderNode =
  | { type: 'toolGroup'; toolCalls: ToolCall[] }
  | { type: 'item'; seg: MessageSegment; i: number }
  | { type: 'task'; anchor: TaskAnchor; key: string };

/**
 * Segment groups with each task anchor placed after the tool call it belongs
 * to.
 *
 * The anchor is the dispatch record, so it sits where the call is rather than
 * at the end of the bubble: a message that starts two jobs would otherwise show
 * both cards below both calls. A task whose call is not on this row (a folded
 * turn hides tool segments, and an old row may lack the call) falls back to the
 * end, which still keeps the record readable.
 */
function buildRenderNodes(
  segments: MessageSegment[],
  tasks: TaskAnchor[] | undefined,
): RenderNode[] {
  const groups = buildSegmentGroups(segments);
  const byCall = new Map<string, TaskAnchor[]>();
  const loose: TaskAnchor[] = [];
  for (const task of tasks ?? []) {
    if (!task.toolCallId) {
      loose.push(task);
      continue;
    }
    const list = byCall.get(task.toolCallId) ?? [];
    list.push(task);
    byCall.set(task.toolCallId, list);
  }
  const nodes: RenderNode[] = [];
  // One dispatch, one card: a live `task` segment and the persisted anchor can
  // describe the same job in one message (a resumed bubble), so the segment
  // claims the id first and the anchor is skipped.
  const renderedJobs = new Set<string>();
  for (const seg of segments) {
    if (seg.type === 'task' && seg.jobId) renderedJobs.add(seg.jobId);
  }
  const take = (toolCallId: string): void => {
    for (const anchor of byCall.get(toolCallId) ?? []) {
      if (renderedJobs.has(anchor.jobId)) continue;
      renderedJobs.add(anchor.jobId);
      nodes.push({ type: 'task', anchor, key: `task-${toolCallId}-${anchor.jobId}` });
    }
    byCall.delete(toolCallId);
  };
  for (const group of groups) {
    if (group.type === 'toolGroup') {
      nodes.push({ type: 'toolGroup', toolCalls: group.toolCalls });
      for (const call of group.toolCalls) take(call.id);
    } else {
      nodes.push({ type: 'item', seg: group.seg, i: group.i });
      if (group.seg.type === 'tool_call' && group.seg.toolCall) take(group.seg.toolCall.id);
    }
  }
  // Anchors whose call never rendered: after the last segment, the fallback.
  let rest = 0;
  for (const list of byCall.values()) {
    for (const anchor of list) {
      if (renderedJobs.has(anchor.jobId)) continue;
      renderedJobs.add(anchor.jobId);
      nodes.push({ type: 'task', anchor, key: `task-loose-${anchor.jobId}-${rest++}` });
    }
  }
  for (const anchor of loose) {
    if (renderedJobs.has(anchor.jobId)) continue;
    renderedJobs.add(anchor.jobId);
    nodes.push({ type: 'task', anchor, key: `task-loose-${anchor.jobId}-${rest++}` });
  }
  return nodes;
}

/**
 * One guard notice in the trace.
 *
 * A steering message the loop injected is a warning: something had to be stopped.
 * `job_result` is not — a background job finished and the model was woken to answer
 * it, which is the system working. Rendering that in the amber "went wrong" palette
 * told the operator the opposite of what had happened.
 */ const GUARD_WARNING_CLASS =
  'flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300';
const GUARD_INFO_CLASS =
  'flex items-start gap-2 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 text-xs text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-neutral-300';

function GuardNote({
  kind,
  text,
  elapsedMs,
}: {
  kind?: string;
  text?: string;
  elapsedMs?: number;
}) {
  const { t } = useTranslation('common');
  const informational = kind === 'job_result';
  const Icon = informational ? Info : AlertTriangle;
  // A job notice with the wall clock reads "finished, 1m 29s" instead of
  // "a job settled": the operator's next question is always how long it took.
  const key =
    informational && typeof elapsedMs === 'number'
      ? 'guardKinds.job_resultDone'
      : `guardKinds.${kind || 'unknown'}`;
  return (
    <div title={text} className={informational ? GUARD_INFO_CLASS : GUARD_WARNING_CLASS}>
      <Icon size={13} className="mt-0.5 shrink-0" />
      <span>
        {t(key, {
          defaultValue: text || t('guardKinds.unknown'),
          ...(typeof elapsedMs === 'number' ? { duration: formatGuardDuration(elapsedMs) } : {}),
        })}
      </span>
    </div>
  );
}

/**
 * One-line reference to a finished job.
 *
 * The wake notice used to draw a second full task card, but the card already
 * lives at the dispatch point (the anchor): this is only the pointer to it. The
 * title comes from the live frame when this tab saw one, so a running job is
 * named before any request; the row's persisted status and wall clock fill in
 * after a reload.
 */
function JobTaskRef({
  jobId,
  title: titleHint,
  elapsedMs,
  status,
  fallbackText,
}: {
  jobId: string;
  title?: string;
  elapsedMs?: number;
  status?: string;
  fallbackText?: string;
}) {
  const { t } = useTranslation('common');
  const live = useBotJobEvent(jobId);
  // The persisted title survives a reload; the live frame only fills the gap
  // for a row written before the title was carried.
  const title = titleHint ?? live?.title;
  const verdict = live?.status ?? status;
  const duration = typeof live?.elapsedMs === 'number' ? live.elapsedMs : elapsedMs;
  const statusWord = verdict ? t(`bots.jobStatus.${verdict}`, { defaultValue: verdict }) : null;
  return (
    <Link
      to={`/bots/jobs/${encodeURIComponent(jobId)}`}
      title={fallbackText}
      aria-label={`${t('guardKinds.job_resultOpen')}: ${title ?? jobId}`}
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 px-1 text-xs text-neutral-500 transition-colors hover:text-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200"
    >
      <Info size={12} className="shrink-0" />
      <span className="min-w-0 truncate">{title ?? jobId}</span>
      {statusWord ? <span className="shrink-0">· {statusWord}</span> : null}
      {typeof duration === 'number' ? (
        <span className="shrink-0 tabular-nums">· {formatGuardDuration(duration)}</span>
      ) : null}
      <ChevronRight size={11} className="shrink-0 opacity-60" />
    </Link>
  );
}

function MessageBubble({ message, readOnly }: MessageBubbleProps) {
  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';
  const footer = message.footer;
  const { showToast } = useToast();
  const { t } = useTranslation('common');
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  /**
   * Settled turns fold their work into the summary row above the bubble: tool
   * calls, the plan the model wrote, and the skill it activated. The transcript
   * then reads as prose with one "work summary" line, instead of a wall of
   * cards between every other sentence — and the live strip is what showed them
   * while the turn actually ran. Rows written before the summary existed (and
   * IM turns, which never write one) keep their inline cards: hiding them would
   * delete the only record of what ran.
   */
  const folded = isAssistant && !!message.trace;
  const foldedTools = folded ? (message.tool_calls ?? []) : [];
  const foldedSkills = folded
    ? Array.from(
        new Set(
          [
            ...(message.segments ?? [])
              .filter((seg) => seg.type === 'skill' && seg.name)
              .map((seg) => seg.name as string),
            ...(message.skill_activated ? [message.skill_activated] : []),
          ].filter(Boolean),
        ),
      )
    : [];
  const visibleSegments = folded
    ? (message.segments ?? []).filter((seg) => seg.type !== 'tool_call' && seg.type !== 'skill')
    : message.segments;
  const hasVisibleSegments = !!visibleSegments && visibleSegments.length > 0;
  /** Nothing to put in the bubble itself (a tool-only row, once folded). */
  const renderBubble =
    hasVisibleSegments || (message.tasks?.length ?? 0) > 0 || !!message.content.trim();

  /**
   * Assistant text → markdown source for ReactMarkdown. With a work summary,
   * `<plan>` blocks are removed here and rendered inside the summary instead;
   * without one they stay inline (a plan is the only trace of that turn's
   * reasoning, so it must not be dropped). `fixCjkEmphasis` rescues emphasis
   * delimiters wedged between CJK letters and punctuation (`**“甲”**还是…`),
   * which CommonMark's flanking rules otherwise render as literal `**`. All of
   * this is re-run on every streaming delta, so it must be idempotent.
   */
  const markdownSource = (text: string): string =>
    folded
      ? fixCjkEmphasis(stripPlanBlocks(text))
      : fixCjkEmphasis(formatPlanBlocks(text, t('chat.taskPlan'), (key) => t(`chat.${key}`)));

  const handleDownload = useCallback(
    async (url: string, filename: string) => {
      // Serve endpoints need the WebUI token — anchor clicks can't set headers,
      // so carry it in the query string (keep the raw URL for bridge parsing).
      const authUrl = withAuthUrl(url);
      if (isElectron()) {
        const api = getElectronAPI();
        if (!api) return;
        // Desktop Bridge: download directly from the local filesystem
        if (url.startsWith('/desktop-bridge-download')) {
          const q = new URL(url, window.location.origin).searchParams;
          const filePath = q.get('path') || '';
          if (!filePath) {
            showToast(t('chat.invalidFilePath'), 'error');
            return;
          }
          const result = await api.saveLocalFile(filePath, filename);
          if (result?.ok) {
            showToast(t('chat.fileSaved'), 'success');
          } else if (result?.error !== 'cancelled') {
            showToast(t('chat.saveFailed'), 'error');
          }
        } else {
          const result = await api.saveFileFromUrl(authUrl, filename);
          if (result?.ok) {
            showToast(t('chat.fileSaved'), 'success');
          } else if (result?.error !== 'cancelled') {
            showToast(t('chat.saveFailed'), 'error');
          }
        }
      } else {
        // WebUI: use browser download via temporary anchor.
        // Append ?download=1 to serve URLs so the server sends
        // Content-Disposition: attachment with the real filename.
        let downloadUrl = authUrl;
        if (authUrl.includes('/api/files/serve') && !authUrl.includes('download=1')) {
          downloadUrl = authUrl.includes('?') ? `${authUrl}&download=1` : `${authUrl}?download=1`;
        }
        const a = document.createElement('a');
        a.href = downloadUrl;
        if (filename && !downloadUrl.includes('download=1')) {
          a.download = filename;
        }
        a.click();
      }
    },
    [showToast],
  );

  // Custom markdown rendering: desktop-bridge links → download buttons, images → constrained size
  const markdownComponents = {
    // Both wrappers exist for the same reason: what the bubble renders has to scroll
    // (or be copied) inside the bubble instead of pushing the message column around.
    // Chat keeps the shared `.markdown-content pre` colours — a code block in a
    // conversation is a block of text, not a terminal panel.
    pre: MarkdownCodeBlock,
    table: MarkdownTable,
    img: ({ src, alt, ...props }: any) => {
      // Only gateway-served images render inline. External image links (e.g.
      // scraped into web_search result snippets) would otherwise flood the
      // chat with images whenever a search output mentions an image URL.
      if (!src || !isChatMediaUrl(src)) {
        return (
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            className="text-blue-600 dark:text-blue-400 underline break-all"
          >
            {alt || src}
          </a>
        );
      }
      // Serve URLs require the token — append it for the <img> request and
      // the lightbox (both can't set Authorization headers).
      const authSrc = withAuthUrl(src);
      // Extract real filename from serve URL for download
      const imgFilename = (() => {
        try {
          const u = new URL(src, window.location.origin);
          const pathParam = u.searchParams.get('path');
          if (pathParam) return pathParam.split('/').pop() || alt || 'image.png';
        } catch {
          /* Ignore malformed URL — fall through to default */
        }
        return alt || 'image.png';
      })();
      return (
        <div className="relative group max-w-[240px]">
          <button
            onClick={() => authSrc && setLightboxUrl(authSrc)}
            className="block w-full rounded-lg overflow-hidden border border-neutral-200 dark:border-neutral-800 hover:opacity-90 transition-opacity cursor-pointer"
          >
            <img
              src={authSrc}
              alt={alt || 'Image'}
              className="w-full h-auto object-cover"
              loading="lazy"
              {...props}
            />
          </button>
          {/* Download button — bottom-right corner, visible on hover */}
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleDownload(authSrc, imgFilename);
            }}
            className="absolute bottom-2 right-2 flex items-center gap-1 px-2 py-1 rounded-lg bg-black/60 hover:bg-black/80 text-white text-xs opacity-0 group-hover:opacity-100 hover-reveal transition-opacity"
          >
            <Download size={12} />
            <span>保存</span>
          </button>
        </div>
      );
    },
    a: ({ href, children, ...props }: any) => {
      if (href && href.startsWith('/desktop-bridge-download')) {
        try {
          const q = new URL(href, window.location.origin).searchParams;
          const fileName = q.get('name') || String(children ?? 'download');
          return (
            <button
              onClick={(e) => {
                e.preventDefault();
                handleDownload(href, fileName);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-800 px-2.5 py-1 text-sm text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors"
            >
              <Download size={14} />
              <span>{children}</span>
            </button>
          );
        } catch {
          /* Ignore malformed URL — fall through to default */
        }
      }
      // Serve/download URLs → render as download button with real filename
      if (href && (href.includes('/api/files/serve') || href.includes('/api/files/download'))) {
        const fileName = (() => {
          try {
            const u = new URL(href, window.location.origin);
            const pathParam = u.searchParams.get('path');
            if (pathParam) return pathParam.split('/').pop() || String(children ?? 'download');
          } catch {
            /* Ignore malformed URL — fall through to default */
          }
          return String(children ?? 'download');
        })();
        return (
          <button
            onClick={(e) => {
              e.preventDefault();
              handleDownload(href, fileName);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-800 px-2.5 py-1 text-sm text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors"
          >
            <Download size={14} />
            <span>{children}</span>
          </button>
        );
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
          {children}
        </a>
      );
    },
  };

  // ── Plan folded into the work summary ──
  // Extracted after `markdownComponents` exists: the plan is markdown too, and
  // it renders inside the summary row with the same link/image/download rules
  // as the bubble itself.
  const plans = folded ? extractPlans(message.content, (key) => t(`chat.${key}`)) : [];
  const planNode =
    plans.length > 0 ? (
      <div className="space-y-1">
        <div className="flex items-center gap-1 text-xs font-medium text-neutral-400 dark:text-neutral-500">
          <FileText size={11} className="shrink-0" />
          {t('chat.taskPlan')}
        </div>
        {plans.map((plan, i) => (
          <div key={`plan-${i}`} className="markdown-content">
            <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={markdownComponents}>
              {plan}
            </ReactMarkdown>
          </div>
        ))}
      </div>
    ) : undefined;

  // NOTE: the old self-service file-serve approval flow (probe a 403
  // /api/files/serve response for { needsApproval, approvalId }, then POST
  // /api/files/approve-serve) is gone: approvals are now server-initiated
  // grants (registerFileServeApproval + safeEqual-checked decision), so the
  // web client can never mint its own approval. No client-side UI remains.

  function formatElapsed(ms: number): string {
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
  }

  /** Levels the reasoning dictionary knows; anything else renders raw. */
  function reasoningLevelLabel(level: string): string {
    if (!REASONING_LABELS.has(level)) return level;
    return t(`settings.models.reasoningLevels.${level}`);
  }

  /**
   * Footer part for the turn's reasoning strength.
   *
   * An `auto` policy is resolved per turn, so the footer composes policy and
   * outcome (`自动→高`) — showing `自动` alone would just echo the selection.
   * A model that decides its own strength reports `auto` as its level, and
   * then the composite collapses to `自动` rather than `自动→自动`.
   */
  function formatReasoning(strength?: { policy: string; level: string }): string | undefined {
    if (!strength) return undefined;
    const level = reasoningLevelLabel(strength.level);
    if (strength.policy !== 'auto' || strength.level === 'auto') return level;
    return `${t('settings.models.reasoningLevels.auto')}→${level}`;
  }

  function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  return (
    <div className={`flex gap-3 ${isUser ? 'flex-row-reverse' : ''}`}>
      {/* Avatar */}
      <div
        className={`shrink-0 flex h-7 w-7 items-center justify-center rounded-full mt-0.5 ${
          isUser
            ? 'bg-neutral-200 text-neutral-600 dark:bg-neutral-700 dark:text-neutral-300'
            : 'bg-neutral-100 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400'
        }`}
      >
        {isUser ? <User size={13} strokeWidth={1.75} /> : <Bot size={13} strokeWidth={1.75} />}
      </div>

      {/* Content */}
      <div className={`flex-1 min-w-0 ${isUser ? 'flex flex-col items-end' : ''}`}>
        {/* Collapsed summary of the work behind this reply. Above the bubble,
            where the live activity strip was, and one line by default: the
            reasoning text is live-only (never stored), so what survives a turn
            is how long the model thought and how many tools it ran. */}
        {isAssistant && message.trace && (
          <TraceSummaryLine
            trace={message.trace}
            tools={foldedTools}
            skills={foldedSkills}
            plan={planNode}
            sessionId={message.session_id}
          />
        )}
        {renderBubble && (
          <div
            className={`rounded-xl px-3 sm:px-4 py-2 sm:py-2.5 text-sm leading-relaxed ${
              isUser
                ? 'bg-neutral-100 text-neutral-900 max-w-[85%] sm:max-w-[80%] dark:bg-neutral-800 dark:text-neutral-100'
                : 'text-neutral-800 dark:text-neutral-200'
            }`}
          >
            {isAssistant ? (
              hasVisibleSegments ? (
                // Render segments in chronological order so tool calls appear
                // interleaved with text rather than all at the bottom.
                <div className="space-y-2">
                  {buildRenderNodes(visibleSegments ?? [], message.tasks).map((node) => {
                    if (node.type === 'toolGroup') {
                      return (
                        <ToolCallsGroup
                          key={node.toolCalls[0]?.id ?? 'tool-group'}
                          toolCalls={node.toolCalls}
                        />
                      );
                    }
                    if (node.type === 'task') {
                      return (
                        <JobNoticeCard
                          key={node.key}
                          jobId={node.anchor.jobId}
                          title={node.anchor.title}
                        />
                      );
                    }
                    const seg = node.seg;
                    const i = node.i;
                    return seg.type === 'text' ? (
                      <div key={i} className="markdown-content">
                        <ReactMarkdown
                          remarkPlugins={REMARK_PLUGINS}
                          components={markdownComponents}
                        >
                          {markdownSource(seg.content || '')}
                        </ReactMarkdown>
                      </div>
                    ) : seg.type === 'tool_call' && seg.toolCall ? (
                      <ToolCallCard key={seg.toolCall.id} toolCall={seg.toolCall} />
                    ) : seg.type === 'skill' ? (
                      <div
                        key={`skill-${i}`}
                        className="flex items-center gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                      >
                        <Zap size={14} className="text-amber-500 dark:text-amber-400 shrink-0" />
                        <span className="text-neutral-700 dark:text-neutral-200">
                          {t(
                            `chat.${(seg.name || '').includes(' | ') ? 'skillMerged' : 'skillActivated'}`,
                          )}
                          ：<strong>{seg.name}</strong>
                        </span>
                      </div>
                    ) : seg.type === 'task' ? (
                      // A dispatch in this turn: the same card the row's task
                      // anchor draws after a reload, at the same position. Until
                      // the call reports its job the card is a placeholder - the
                      // dispatch is visible from its start, not from its end.
                      seg.jobId ? (
                        <JobNoticeCard
                          key={`task-${seg.jobId}-${i}`}
                          jobId={seg.jobId}
                          title={seg.title}
                        />
                      ) : (
                        <div
                          key={`task-${seg.toolCallId ?? i}`}
                          className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                            seg.failed
                              ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'
                              : 'border-neutral-200 bg-white text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400'
                          }`}
                        >
                          {seg.failed ? (
                            <AlertTriangle size={13} className="shrink-0" />
                          ) : (
                            <Loader2 size={13} className="shrink-0 animate-spin" />
                          )}
                          <span className="min-w-0 flex-1 truncate font-medium text-neutral-700 dark:text-neutral-200">
                            {seg.title || t('bots.task.dispatching')}
                          </span>
                          <span className="shrink-0">
                            {seg.failed ? t('bots.task.notStarted') : t('bots.task.dispatching')}
                          </span>
                        </div>
                      )
                    ) : seg.type === 'guard' ? (
                      // Never a chat row: it surfaces here, in the trace. A job
                      // notice knows its job id, so it opens into that job's row
                      // and log instead of being a sentence with a tooltip.
                      seg.kind === 'job_result' && seg.id ? (
                        // One task, one card: when this row already anchors the
                        // task (the dispatch and the wake landed together), the
                        // reference would be the same thing twice.
                        message.tasks?.some((task) => task.jobId === seg.id) ? null : (
                          <JobTaskRef
                            key={`guard-${seg.id}`}
                            jobId={seg.id}
                            title={seg.title}
                            elapsedMs={seg.elapsedMs}
                            status={seg.status}
                            fallbackText={seg.text}
                          />
                        )
                      ) : (
                        <GuardNote
                          key={seg.id ? `guard-${seg.id}` : `guard-${i}`}
                          kind={seg.kind}
                          text={seg.text}
                          elapsedMs={seg.elapsedMs}
                        />
                      )
                    ) : seg.type === 'media' && seg.media ? (
                      <div key={`media-${i}`} className="my-1">
                        {seg.media.type === 'image' ? (
                          <button
                            onClick={() => setLightboxUrl(withAuthUrl(seg.media!.url))}
                            className="block max-w-[240px] rounded-lg overflow-hidden border border-neutral-200 dark:border-neutral-800 hover:opacity-90 transition-opacity cursor-pointer"
                          >
                            <img
                              src={withAuthUrl(seg.media.url)}
                              alt={seg.media.alt || seg.media.name || 'Image'}
                              className="w-full h-auto object-cover"
                              loading="lazy"
                            />
                          </button>
                        ) : seg.media.type === 'video' ? (
                          <video
                            src={withAuthUrl(seg.media.url)}
                            controls
                            className="max-w-full rounded-lg border border-neutral-200 dark:border-neutral-800"
                            style={{ maxHeight: '300px' }}
                          />
                        ) : (
                          <button
                            onClick={() =>
                              handleDownload(seg.media!.url, seg.media!.name || 'download')
                            }
                            className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 px-3 py-2 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors group"
                          >
                            <Download
                              size={14}
                              className="text-neutral-400 group-hover:text-neutral-600 dark:group-hover:text-neutral-300"
                            />
                            <span className="text-neutral-700 dark:text-neutral-300">
                              {seg.media.name}
                            </span>
                            {seg.media.size != null && (
                              <span className="text-neutral-400 dark:text-neutral-500 text-xs">
                                {formatFileSize(seg.media.size)}
                              </span>
                            )}
                          </button>
                        )}
                      </div>
                    ) : null;
                  })}
                </div>
              ) : (
                // Legacy rendering: all text first, then tool cards at the bottom.
                // Used for API-fetched history which doesn't have segments.
                <>
                  <div className="markdown-content">
                    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={markdownComponents}>
                      {markdownSource(message.content)}
                    </ReactMarkdown>
                  </div>
                  {foldedTools.length === 0 &&
                    message.tool_calls &&
                    message.tool_calls.length > 0 && (
                      <div className="mt-2 space-y-2 w-full">
                        {message.tool_calls.length >= 2 ? (
                          <ToolCallsGroup toolCalls={message.tool_calls} />
                        ) : (
                          <ToolCallCard
                            key={message.tool_calls[0]?.id ?? 0}
                            toolCall={message.tool_calls[0]!}
                          />
                        )}
                      </div>
                    )}
                  {(message.tasks ?? []).map((anchor, index) => (
                    <div key={`task-${anchor.jobId}-${index}`} className="mt-2">
                      <JobNoticeCard jobId={anchor.jobId} title={anchor.title} />
                    </div>
                  ))}
                </>
              )
            ) : (
              // User messages: render as plain text with preserved line breaks.
              // ReactMarkdown would collapse single \n to spaces per the CommonMark
              // spec, but users expect copy-pasted multi-line text to keep its
              // line breaks (e.g. pasting from tmux/macOS into the chat input).
              // break-words (overflow-wrap: break-word) prevents long unbroken
              // strings like URLs with query params from overflowing the bubble.
              // Strip file reference markdown so raw `[filename](url)` doesn't show
              // alongside the download buttons rendered from the `files` array.
              <div className="whitespace-pre-wrap break-words text-sm">
                {stripFileRefs(message.content)}
              </div>
            )}
          </div>
        )}

        {/* A steer has no reply of its own below: the model answered it inside
            the turn that was already running, above this message. The badge is
            what keeps that from reading as a lost answer. */}
        {isUser && message.steer && (
          <span
            title={t('chat.steerBadgeHint')}
            className="mt-1 inline-flex items-center gap-1 px-1 text-[11px] text-neutral-400 dark:text-neutral-500"
          >
            <CornerUpRight size={11} className="shrink-0" />
            {t('chat.steerBadge')}
          </span>
        )}

        {/* User-uploaded file attachments — render as download buttons */}
        {isUser && message.files && message.files.length > 0 && (
          <div className="mt-2 space-y-1">
            {message.files.map((file, i) => {
              const isServeUrl = file.path.startsWith('/api/files/');
              const href = isServeUrl
                ? file.path.includes('?')
                  ? `${file.path}&download=1`
                  : `${file.path}?download=1`
                : `/api/files/download?path=${encodeURIComponent(file.path)}`;
              return (
                <button
                  key={i}
                  onClick={() => handleDownload(href, file.name)}
                  className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 px-3 py-2 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors group"
                >
                  <Download
                    size={14}
                    className="text-neutral-400 group-hover:text-neutral-600 dark:group-hover:text-neutral-300"
                  />
                  <span className="text-neutral-700 dark:text-neutral-300">{file.name}</span>
                  {file.size != null && (
                    <span className="text-neutral-400 dark:text-neutral-500 text-xs">
                      {formatFileSize(file.size)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Generated images — fallback: extract from markdown content at render time.
            Skip for user messages — ReactMarkdown already renders images inline. */}
        {!isUser &&
          (() => {
            const extracted: { url: string; alt?: string }[] = (message.images || []).filter(
              (img) => isChatMediaUrl(img.url),
            );
            if (extracted.length === 0 && message.content) {
              // Extract images from markdown content as fallback
              const imgRegex = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
              let m: RegExpExecArray | null;
              while ((m = imgRegex.exec(message.content)) !== null) {
                const url = m[2];
                if (url && isChatMediaUrl(url)) {
                  extracted.push({ alt: m[1] || undefined, url });
                }
              }
            }
            if (extracted.length === 0) return null;
            return (
              <div className="mt-2 flex flex-wrap gap-2">
                {extracted.map((img, i) => {
                  // Extract filename from URL (e.g. /api/files/serve?path=foo.png → foo.png)
                  const imgFilename = (() => {
                    try {
                      const u = new URL(img.url, window.location.origin);
                      const pathParam = u.searchParams.get('path');
                      if (pathParam) return pathParam.split('/').pop() || `image-${i + 1}.png`;
                      const pathname = u.pathname;
                      const name = pathname.split('/').pop();
                      if (name && name !== 'serve') return name;
                    } catch {
                      /* Ignore malformed URL — fall through to default */
                    }
                    return img.alt || `image-${i + 1}.png`;
                  })();
                  return (
                    <div key={i} className="flex flex-col gap-1">
                      <div className="relative group">
                        <button
                          onClick={() => setLightboxUrl(withAuthUrl(img.url))}
                          className="block max-w-[240px] rounded-lg overflow-hidden border border-neutral-200 dark:border-neutral-800 hover:opacity-90 transition-opacity cursor-pointer"
                        >
                          <img
                            src={withAuthUrl(img.url)}
                            alt={img.alt || 'Generated image'}
                            className="w-full h-auto object-cover"
                            loading="lazy"
                          />
                        </button>
                        {/* Download button — bottom-right corner, visible on hover */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDownload(img.url, imgFilename);
                          }}
                          className="absolute bottom-2 right-2 flex items-center gap-1 px-2 py-1 rounded-lg bg-black/60 hover:bg-black/80 text-white text-xs opacity-0 group-hover:opacity-100 hover-reveal transition-opacity"
                          title={t('chat.downloadImage')}
                        >
                          <Download size={12} />
                          <span>保存</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}

        {/* Generated files (assistant only — user files rendered above) */}
        {!isUser && message.files && message.files.length > 0 && (
          <div className="mt-2 space-y-1">
            {message.files.map((file, i) => {
              // If path is already a serve/download URL, use it directly.
              // /api/files/serve URLs need ?download=1 for attachment mode.
              // /dl/ URLs already serve with Content-Disposition: attachment for files.
              const isServeUrl =
                file.path.startsWith('/api/files/') ||
                file.path.startsWith('/dl/') ||
                file.path.startsWith('/desktop-bridge-download');
              const href = isServeUrl
                ? file.path.startsWith('/dl/') || file.path.startsWith('/desktop-bridge-download')
                  ? file.path
                  : file.path.includes('?')
                    ? `${file.path}&download=1`
                    : `${file.path}?download=1`
                : `/api/files/download?path=${encodeURIComponent(file.path)}`;
              return (
                <button
                  key={i}
                  onClick={() => handleDownload(href, file.name)}
                  className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 px-3 py-2 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors group"
                >
                  <Download
                    size={14}
                    className="text-neutral-400 group-hover:text-neutral-600 dark:group-hover:text-neutral-300"
                  />
                  <span className="text-neutral-700 dark:text-neutral-300">{file.name}</span>
                  {file.size != null && (
                    <span className="text-neutral-400 dark:text-neutral-500 text-xs">
                      {formatFileSize(file.size)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {message.approval && !readOnly && (
          <div className="mt-2 w-full">
            <ApprovalCard
              approvalId={message.approval.approvalId}
              toolName={
                message.approval.command.length > 50
                  ? message.approval.command.slice(0, 50) + '...'
                  : message.approval.command
              }
              commandText={message.approval.command}
              riskLevel={message.approval.risk}
              reason={message.approval.reason || ''}
              initialStatus={message.approval.status}
              timeoutReason={message.approval.timeoutReason}
              onResolve={async (id, decision: ApprovalDecision) => {
                try {
                  await apiRequest(`/api/approvals/${id}/resolve`, {
                    method: 'POST',
                    body: JSON.stringify({ decision }),
                  });
                } catch (err) {
                  console.error('Failed to resolve approval:', err);
                }
              }}
            />
          </div>
        )}

        {message.userQuestion && !readOnly && (
          <div className="mt-2 w-full">
            <UserQuestionCard
              data={{
                requestId: message.userQuestion.requestId,
                question: message.userQuestion.question,
                options: message.userQuestion.options,
              }}
              initialStatus={message.userQuestion.status}
              initialAnswer={message.userQuestion.answer}
              onResolve={(_id: string, _answer: string) => {
                // Answer already submitted via REST API in the component
              }}
            />
          </div>
        )}

        {message.harnessImprovement && !readOnly && (
          <div className="mt-2 w-full">
            <HarnessImprovementCard
              proposal={message.harnessImprovement}
              onDecision={async (action: string, editedValue?: string) => {
                try {
                  await apiRequest(
                    `/api/harness/proposals/${message.harnessImprovement!.id}/decide`,
                    {
                      method: 'POST',
                      body: JSON.stringify({ action, editedValue }),
                    },
                  );
                } catch (err) {
                  console.error('Failed to submit harness improvement decision:', err);
                }
              }}
            />
          </div>
        )}

        {/* Footer — matches Feishu buildCompletedCard format:
            agentName · 已完成 · 耗时 xs · model · ↓ in ↑ out · 缓存命中 xx% */}
        {message.error &&
          (() => {
            const err: ChatProviderError =
              typeof message.error === 'string'
                ? { kind: 'unknown', rawError: message.error }
                : message.error;
            const kindKey: Record<ChatProviderError['kind'], string> = {
              rate_limited: 'chat.errorRateLimited',
              model_not_found: 'chat.errorModelNotFound',
              auth: 'chat.errorAuth',
              network: 'chat.errorNetwork',
              unknown: 'chat.errorUnknown',
            };
            return (
              <div className="mt-1.5 rounded-lg border border-neutral-200 px-3 py-2 text-xs text-red-600/80 dark:border-neutral-700/60 dark:text-red-400/80">
                <span className="font-medium">⚠️ {t('chat.error')}：</span>
                <span className="break-all">{t(kindKey[err.kind])}</span>
                {err.failedModels && err.failedModels.length > 0 && (
                  <span className="ml-1 opacity-80">（{err.failedModels.join(' → ')}）</span>
                )}
                {err.rawError && (
                  <details className="mt-1 text-neutral-500 dark:text-neutral-400">
                    <summary className="cursor-pointer select-none opacity-70 hover:opacity-100">
                      {t('chat.errorDetail')}
                    </summary>
                    <div className="mt-1 break-all font-mono text-[11px] leading-relaxed opacity-80">
                      {err.rawError}
                    </div>
                  </details>
                )}
              </div>
            );
          })()}
        {/* Image lightbox */}
        {lightboxUrl && (
          <div
            className="fixed inset-0 z-[300] flex items-center justify-center bg-black/80 p-4 cursor-pointer"
            onClick={() => setLightboxUrl(null)}
          >
            <button
              className="absolute top-4 right-4 rounded-full bg-white/10 p-2 hover:bg-white/20 transition-colors"
              onClick={() => setLightboxUrl(null)}
            >
              <X size={20} className="text-white" />
            </button>
            <img
              src={lightboxUrl}
              alt="Preview"
              className="max-w-full max-h-[90vh] object-contain rounded-lg"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        )}

        {isAssistant && (
          <div className="mt-1 px-1 text-[11px] text-neutral-400 dark:text-neutral-500">
            {(() => {
              const parts: string[] = [];
              if (footer?.agentName) parts.push(footer.agentName);
              if (footer?.completed) parts.push(t('chat.completed'));
              if (footer?.elapsed != null) parts.push(`耗时 ${formatElapsed(footer.elapsed)}`);
              if (footer?.model) parts.push(footer.model);
              if (footer?.showReasoning) {
                const reasoning = formatReasoning(footer.reasoning);
                if (reasoning) parts.push(reasoning);
              }
              if (footer?.showUsage && footer?.usage) {
                const inputTokens =
                  (footer.usage.input ?? 0) +
                  (footer.usage.cacheRead ?? 0) +
                  (footer.usage.cacheWrite ?? 0);
                parts.push(`↓${inputTokens} ↑${footer.usage.output ?? 0}`);
              }
              if (footer?.showCacheHitRate && footer?.usage) {
                const promptTokens =
                  (footer.usage.input ?? 0) +
                  (footer.usage.cacheRead ?? 0) +
                  (footer.usage.cacheWrite ?? 0);
                if (promptTokens > 0) {
                  const rate = (((footer.usage.cacheRead ?? 0) / promptTokens) * 100).toFixed(1);
                  parts.push(`缓存命中 ${rate}%`);
                }
              }
              return parts.join(' · ');
            })()}
          </div>
        )}
      </div>
    </div>
  );
}

// Memoized: during streaming, only the active bubble's message object changes
// identity per delta — memo prevents every other bubble from re-rendering
// (including full markdown re-parses) on each text_delta.
export default React.memo(MessageBubble);
