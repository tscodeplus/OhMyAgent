import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Shield, Check, CheckCircle2, Star, X, XCircle } from 'lucide-react';
import Button from '../ui/Button';
import CopyIconButton from '../ui/CopyIconButton';

export type ApprovalDecision =
  'approve_once' | 'approve_session' | 'approve_always' | 'reject_once';

interface ApprovalCardProps {
  approvalId: string;
  toolName: string;
  commandText: string;
  riskLevel: 'low' | 'medium' | 'high';
  reason: string;
  /** Initial status from persisted data (e.g. 'approved' from API after page refresh). */
  initialStatus?: 'pending' | 'approved' | 'rejected';
  /** Set when auto-rejected by timeout. Shows a specific reason message. */
  timeoutReason?: string;
  expiresAt?: string;
  onResolve?: (id: string, decision: ApprovalDecision) => void;
}

const riskColors: Record<string, string> = {
  low: 'bg-success/10 text-success border-success/30',
  medium: 'bg-warning/10 text-warning border-warning/30',
  high: 'bg-danger/10 text-danger border-danger/30',
};

const decisionLabels: Record<ApprovalDecision, { icon: ReactNode; text: string }> = {
  approve_once: { icon: <Check size={14} className="text-green-500" />, text: 'chat.approveOnce' },
  approve_session: {
    icon: <Check size={14} className="text-green-500" />,
    text: 'chat.approveSession',
  },
  approve_always: {
    icon: <Star size={14} className="text-yellow-500" />,
    text: 'chat.alwaysAllow',
  },
  reject_once: { icon: <X size={14} className="text-red-500" />, text: 'chat.reject' },
};

/**
 * The server packs the approval subject as `<tool> <args-json>` (generic-tool and
 * file-access gates) or as a bare shell command (shell gate, whose first word is
 * then the binary: `rm`, `grep`, …). Only that leading word is shown in the
 * header — the rest is a JSON arg blob full of long path segments with no break
 * opportunities, which on a phone pushes the header text far past the card
 * border. The full subject is rendered in the <pre> below it.
 */
function approvalToolLabel(subject: string): string {
  const first = subject.trim().split(/\s+/)[0] ?? '';
  return /^[A-Za-z][\w.-]{0,39}$/.test(first) ? first : '';
}

export default function ApprovalCard({
  approvalId,
  toolName,
  commandText,
  riskLevel,
  reason,
  initialStatus,
  timeoutReason,
  expiresAt: _expiresAt,
  onResolve,
}: ApprovalCardProps) {
  const { t } = useTranslation('common');
  const [localStatus, setLocalStatus] = useState<'pending' | 'approved' | 'rejected' | null>(null);
  const toolLabel = approvalToolLabel(toolName || commandText);

  // Derive effective status: initialStatus from props (SSE / page refresh)
  // takes precedence over local state set by button clicks. This ensures
  // approval_resolved SSE events update the card immediately.
  const status =
    initialStatus && initialStatus !== 'pending'
      ? initialStatus
      : localStatus || initialStatus || 'pending';

  const handleResolve = (decision: ApprovalDecision) => {
    if (decision.startsWith('approve')) {
      setLocalStatus('approved');
    } else {
      setLocalStatus('rejected');
    }
    onResolve?.(approvalId, decision);
  };

  if (status !== 'pending') {
    const rejectedLabel = timeoutReason
      ? timeoutReason === 'steered'
        ? t('chat.steeredRejected', '收到新消息，自动拒绝未审批项')
        : timeoutReason === 'stale_after_restart'
          ? // Orphaned by a restart, not by the approval clock: the wait never
            // timed out, the process holding the pending promise went away.
            t('chat.restartRejected', '服务重启，未完成的审批已自动拒绝')
          : t('chat.timeoutRejected', '超时已自动拒绝')
      : t('chat.rejected');
    // A resolved request is a receipt, not a call to action: it uses the same
    // neutral card chrome as a tool-call row, with only the status icon coloured.
    // A success/danger tinted border at the same weight as the pending card read
    // as one more thing demanding attention, wedged between the transcript's
    // recessive tool rows.
    return (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm text-neutral-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200">
        <span className="shrink-0">
          {status === 'approved' ? (
            <CheckCircle2 size={14} className="text-success" />
          ) : (
            <XCircle size={14} className="text-danger" />
          )}
        </span>
        {/* No `shrink-0` on the label: the auto-reject reasons are full sentences,
            and on a phone they have to wrap instead of pushing the tool name out
            of the card. */}
        <span className="min-w-0 break-words font-medium">
          {status === 'approved' ? t('chat.approved') : rejectedLabel}
        </span>
        <span className="min-w-0 break-words text-neutral-500 dark:text-neutral-400">
          {toolLabel || toolName}
        </span>
      </div>
    );
  }

  return (
    <div className={`rounded-lg border px-3 py-3 sm:px-4 ${riskColors[riskLevel]}`}>
      <div className="mb-2 flex items-start gap-2">
        <Shield size={16} className="mt-0.5 shrink-0" />
        <span className="min-w-0 break-words text-sm font-semibold">
          {t('chat.approvalRequest')}
          {toolLabel ? `: ${toolLabel}` : ''}
        </span>
      </div>
      {/* The command being approved is the thing the reader may want to run (or hand to
          someone else), so it gets the same copy control the transcript's code blocks
          have; `pr-8` keeps the text out from under it. `break-words` matters: shell
          commands are full of long paths and URLs with no break opportunities, and
          `pre-wrap` alone lets them run past the card border on a phone. */}
      <div className="relative mb-2 min-w-0">
        <pre className="whitespace-pre-wrap break-words rounded bg-black/10 px-2 py-1 pr-8 text-xs">
          {commandText}
        </pre>
        <CopyIconButton value={commandText} className="absolute right-1 top-1" />
      </div>
      {reason && <p className="mb-3 break-words text-xs">{reason}</p>}
      {/* Icon-only buttons were unreadable on phones (two identical green ticks for
          approve-once and approve-session, a star, an X) — the label stays visible at
          every width instead. One button per row below `sm`: the zh labels are too
          long for a two-column grid on a 360px screen. */}
      <div className="grid grid-cols-1 gap-1.5 sm:flex sm:flex-wrap sm:gap-2">
        {(
          ['approve_once', 'approve_session', 'approve_always', 'reject_once'] as ApprovalDecision[]
        ).map((decision) => {
          const label = t(decisionLabels[decision].text);
          return (
            <Button
              key={decision}
              size="sm"
              variant={decision === 'reject_once' ? 'danger' : 'primary'}
              onClick={() => handleResolve(decision)}
              title={label}
              className="justify-start sm:justify-center"
            >
              <span className="shrink-0">{decisionLabels[decision].icon}</span>
              <span>{label}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}
