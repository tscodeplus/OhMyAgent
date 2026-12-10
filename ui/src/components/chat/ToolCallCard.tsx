import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Wrench, ChevronDown, ChevronRight, Loader2, CheckCircle2, XCircle } from 'lucide-react';
import CopyIconButton from '../ui/CopyIconButton';
import type { ToolCall } from '../../types/session';
import { describeToolCall, formatToolDuration } from '../../utils/toolLabel';

interface ToolCallCardProps {
  toolCall: ToolCall;
  /**
   * Render the details only, with no card chrome and no second toggle.
   *
   * The activity strip and the history summary already show this call as a
   * one-line row — that row *is* the header. Rendering the full card under it
   * meant the first click promised details and delivered another collapsed
   * header, so seeing a command took two clicks. One click, one level.
   */
  bodyOnly?: boolean;
}

/** Parameters and output, shared by the card and the row-expansion form. */
function ToolCallDetails({ toolCall }: { toolCall: ToolCall }) {
  return (
    <div className="text-xs space-y-2">
      {/* Both blocks get a copy button: the parameters of a `bash` call are the
          command, and the output is the receipt — a tool card is the one place in a
          session where the text exists to be pasted somewhere else. */}
      <div>
        <div className="flex items-center gap-1">
          <span className="font-semibold text-neutral-500 dark:text-neutral-400">Parameters:</span>
          <CopyIconButton value={JSON.stringify(toolCall.arguments, null, 2)} className="ml-auto" />
        </div>
        {/* `break-words` is load-bearing for URLs and base64 blobs: a
            pre-wrap block still overflows on a phone when the value has no
            break opportunity of its own. */}
        <pre className="mt-1 whitespace-pre-wrap break-words text-neutral-900 dark:text-neutral-100">
          {JSON.stringify(toolCall.arguments, null, 2)}
        </pre>
      </div>
      {toolCall.output && (
        <div>
          <div className="flex items-center gap-1">
            <span className="font-semibold text-neutral-500 dark:text-neutral-400">Output:</span>
            <CopyIconButton value={toolCall.output} className="ml-auto" />
          </div>
          <pre className="mt-1 whitespace-pre-wrap break-words text-neutral-900 dark:text-neutral-100">
            {toolCall.output}
          </pre>
        </div>
      )}
    </div>
  );
}

export default function ToolCallCard({ toolCall, bodyOnly = false }: ToolCallCardProps) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(false);

  const statusIcon = {
    running: <Loader2 size={14} className="animate-spin text-warning" />,
    success: <CheckCircle2 size={14} className="text-success" />,
    error: <XCircle size={14} className="text-danger" />,
  };

  // Computed once: the header shows it as a one-line subject, and rendering a
  // row is not the place to re-derive it twice.
  const label = describeToolCall(toolCall.name, toolCall.arguments);

  if (bodyOnly) {
    return (
      <div className="mt-1 rounded-md bg-neutral-100 px-2.5 py-2 dark:bg-neutral-800/60">
        <ToolCallDetails toolCall={toolCall} />
      </div>
    );
  }

  return (
    <div className="border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden bg-white dark:bg-neutral-900">
      <button
        onClick={() => setExpanded(!expanded)}
        // `text-left` is load-bearing: a <button> centers its own text, and this
        // header wraps on a phone. Centered lines put the tool name under a
        // label it no longer sits beside, so the two read as separate, oddly
        // indented blocks.
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
      >
        <span className="shrink-0">
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
        <Wrench size={14} className="shrink-0 text-neutral-500 dark:text-neutral-400" />
        {/* The prefix is a label, not content: the wrench icon already says
            "tool", so on a narrow screen it is the first thing to go rather
            than the name of the call. */}
        <span className="hidden shrink-0 text-neutral-500 sm:inline dark:text-neutral-400">
          {t('chat.toolCall')}
        </span>
        {/* No `shrink-0`: a long MCP name has to be allowed to ellipsize, or the
            row overflows the card on a narrow screen instead of truncating. */}
        <span className="min-w-0 truncate font-medium">{toolCall.name}</span>
        {/* What the call was about, and how long it took — the two things a
            reader asks of a tool line. Both come from the server, so a replayed
            stream and the persisted history show the same numbers. */}
        {label && (
          <span className="min-w-0 truncate text-xs text-neutral-500 dark:text-neutral-400">
            {label}
          </span>
        )}
        {toolCall.durationMs !== undefined && (
          <span className="ml-auto shrink-0 tabular-nums text-xs text-neutral-400 dark:text-neutral-500">
            {formatToolDuration(toolCall.durationMs)}
          </span>
        )}
        <span className="shrink-0">{statusIcon[toolCall.status]}</span>
      </button>
      {expanded && (
        <div className="px-4 py-2 border-t border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-800/50">
          <ToolCallDetails toolCall={toolCall} />
        </div>
      )}
    </div>
  );
}
