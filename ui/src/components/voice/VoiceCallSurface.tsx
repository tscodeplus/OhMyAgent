import { useTranslation } from 'react-i18next';
import { AlertCircle, MessageSquare, Mic, MicOff, PhoneOff, X } from 'lucide-react';
import type { VoiceSessionStatus } from '../../lib/voice/useVoiceSession';
import type { VoiceServerState } from '../../lib/voice/protocol';
import VoiceOrb, { resolveVoiceOrbState } from './VoiceOrb';
import { useVoiceCallController, useVoiceCallUi } from './VoiceCallProvider';

function statusLabelKey(status: VoiceSessionStatus, voiceState: VoiceServerState | null): string {
  if (status === 'starting') return 'voice.status.connecting';
  if (status === 'active') return `voice.status.${voiceState ?? 'connecting'}`;
  return 'voice.status.idle';
}

const DOT_TONE: Record<string, string> = {
  connecting: 'bg-neutral-400 dark:bg-neutral-500',
  listening: 'bg-sky-500 dark:bg-sky-400',
  thinking: 'bg-violet-500 dark:bg-violet-400',
  speaking: 'bg-emerald-500 dark:bg-emerald-400',
  waiting_user: 'bg-amber-500 dark:bg-amber-400',
  muted: 'bg-neutral-400 dark:bg-neutral-500',
};

interface ErrorNoticeProps {
  code: string;
  text: string;
  onDismiss: () => void;
}

/**
 * Compact inline notice blending with the composer surfaces: a neutral card
 * matching the "switch to chat" pill, with a small red exclamation accent.
 */
function ErrorNotice({ code, text, onDismiss }: ErrorNoticeProps) {
  const { t } = useTranslation('common');
  const informational = code === 'insecure_context';
  return (
    <div
      role="alert"
      className="inline-flex min-h-[56px] w-fit min-w-0 max-w-full items-center gap-2.5 rounded-lg border px-3.5 py-3 text-[13px] leading-5 text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800/80 dark:text-neutral-300 border-neutral-200 bg-neutral-50"
    >
      <AlertCircle
        size={16}
        className={`shrink-0 ${
          informational ? 'text-red-500 dark:text-red-400' : 'text-red-600 dark:text-red-300'
        }`}
      />
      <span className="min-w-0 flex-1 self-center break-words">{text}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('voice.dismiss')}
        title={t('voice.dismiss')}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-neutral-400 transition-colors hover:bg-neutral-200/70 hover:text-neutral-600 dark:text-neutral-500 dark:hover:bg-white/10 dark:hover:text-neutral-300"
      >
        <X size={15} strokeWidth={2} />
      </button>
    </div>
  );
}

interface VoiceCallSurfaceProps {
  status: VoiceSessionStatus;
  voiceState: VoiceServerState | null;
  muted: boolean;
  error: { code: string; message?: string } | null;
  onToggleMute: () => void;
  onHangup: () => void;
  onDismissError: () => void;
  onBackToChat: () => void;
}

/**
 * Inline voice-call composer: replaces the chat textarea with the animated
 * orb while keeping the exact same outer box (width, rounded-xl border,
 * light/dark surfaces and height as the 4-row textarea). The only controls are
 * mute/hangup and the always-visible "switch to chat" pill; no transcript,
 * caption or text input.
 */
export default function VoiceCallSurface({
  status,
  voiceState,
  muted,
  error,
  onToggleMute,
  onHangup,
  onDismissError,
  onBackToChat,
}: VoiceCallSurfaceProps) {
  const { t } = useTranslation('common');
  const active = status !== 'idle';
  const orbState = resolveVoiceOrbState(status, voiceState, muted);
  const labelKey = statusLabelKey(status, voiceState);
  const statusLabel = t(labelKey);
  const errorText = error
    ? t(`voice.errors.${error.code}`, {
        defaultValue: error.message || t('voice.errors.unknown'),
      })
    : '';

  const muteButton = (
    <button
      type="button"
      onClick={onToggleMute}
      disabled={status !== 'active'}
      aria-label={muted ? t('voice.unmute') : t('voice.mute')}
      aria-pressed={muted}
      title={muted ? t('voice.unmute') : t('voice.mute')}
      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 sm:h-10 sm:w-10 ${
        muted
          ? 'bg-amber-400 text-neutral-950 hover:bg-amber-300'
          : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200 dark:bg-white/10 dark:text-neutral-200 dark:hover:bg-white/20'
      }`}
    >
      {muted ? <MicOff size={17} /> : <Mic size={17} />}
    </button>
  );
  const hangupButton = (
    <button
      type="button"
      onClick={onHangup}
      aria-label={t('voice.hangup')}
      title={t('voice.hangup')}
      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-500 text-white transition-colors hover:bg-red-600 sm:h-10 sm:w-10 dark:bg-red-500 dark:hover:bg-red-400"
    >
      <PhoneOff size={17} />
    </button>
  );

  return (
    <div
      role="group"
      aria-label={t('voice.panelTitle')}
      className="voice-composer relative flex min-h-[131px] w-full overflow-hidden rounded-xl border border-neutral-300 bg-white text-neutral-900 sm:min-h-[133px] dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100"
    >
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-8 items-center justify-between gap-2 px-2.5 sm:px-3">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] font-medium leading-none text-neutral-500 dark:text-neutral-400">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_TONE[orbState] ?? DOT_TONE.connecting}`}
            aria-hidden="true"
          />
          <span className="truncate">
            {statusLabel}
            {active && muted ? ` · ${t('voice.muted')}` : ''}
          </span>
        </span>
        <button
          type="button"
          onClick={onBackToChat}
          aria-label={t('voice.backToChat')}
          title={t('voice.backToChat')}
          className="pointer-events-auto inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-neutral-200 bg-neutral-50 px-2 text-[11px] font-medium text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700 dark:hover:text-neutral-100"
        >
          <MessageSquare size={12} className="shrink-0" aria-hidden="true" />
          <span className="hidden whitespace-nowrap min-[360px]:inline">
            {t('voice.backToChat')}
          </span>
          <span className="whitespace-nowrap min-[360px]:hidden">{t('voice.chatShort')}</span>
        </button>
      </div>

      <span className="sr-only" aria-live="polite">
        {statusLabel}
        {active && muted ? ` · ${t('voice.muted')}` : ''}
      </span>

      {error ? (
        active ? (
          <div className="flex min-h-0 flex-1 items-center justify-center gap-3 px-3 pb-2 pt-7 sm:gap-4 sm:px-4">
            <VoiceOrb
              compact
              status={status}
              voiceState={voiceState}
              muted={muted}
              label={statusLabel}
            />
            <div className="flex min-w-0 max-w-[20rem] flex-1 flex-col gap-2">
              <ErrorNotice code={error.code} text={errorText} onDismiss={onDismissError} />
              <div className="flex items-center gap-1.5">
                {muteButton}
                {hangupButton}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center gap-3 px-3 pb-1.5 pt-6 sm:gap-4 sm:px-4">
            <VoiceOrb
              compact
              status={status}
              voiceState={voiceState}
              muted={muted}
              label={statusLabel}
            />
            <ErrorNotice code={error.code} text={errorText} onDismiss={onDismissError} />
          </div>
        )
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-3 px-3 sm:gap-5">
          {active && muteButton}
          <VoiceOrb
            compact
            status={status}
            voiceState={voiceState}
            muted={muted}
            label={statusLabel}
          />
          {active && hangupButton}
        </div>
      )}
    </div>
  );
}

/** Connects the inline surface to the page-level voice provider. */
export function VoiceCallSurfaceHost() {
  const voice = useVoiceCallController();
  const ui = useVoiceCallUi();
  if (!voice) return null;
  return (
    <VoiceCallSurface
      status={voice.status}
      voiceState={voice.voiceState}
      muted={voice.muted}
      error={voice.error}
      onToggleMute={voice.toggleMute}
      onHangup={ui.hangUp}
      onDismissError={voice.dismissError}
      onBackToChat={ui.backToChat}
    />
  );
}
