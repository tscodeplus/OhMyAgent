import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  Hand,
  MessageSquare,
  PhoneOff,
  RotateCw,
  Speaker,
  VolumeX,
  X,
} from 'lucide-react';
import type { VoiceSessionStatus } from '../../lib/voice/useVoiceSession';
import type { VoiceServerState } from '../../lib/voice/protocol';
import VoiceOrb, { resolveVoiceOrbState } from './VoiceOrb';
import { useVoiceCallController, useVoiceCallUi } from './VoiceCallProvider';

function statusLabelKey(
  status: VoiceSessionStatus,
  voiceState: VoiceServerState | null,
  autoReconnecting = false,
): string {
  if (autoReconnecting) return 'voice.status.reconnecting';
  if (status === 'starting') return 'voice.status.connecting';
  if (status === 'active') return `voice.status.${voiceState ?? 'connecting'}`;
  return 'voice.status.idle';
}

const DOT_TONE: Record<string, string> = {
  idle: 'bg-neutral-300 dark:bg-neutral-600',
  connecting: 'bg-neutral-400 dark:bg-neutral-500',
  listening: 'bg-emerald-500 dark:bg-emerald-400',
  thinking: 'bg-violet-500 dark:bg-violet-400',
  speaking: 'bg-sky-500 dark:bg-sky-400',
  waiting_user: 'bg-amber-500 dark:bg-amber-400',
  muted: 'bg-neutral-400 dark:bg-neutral-500',
};

interface ErrorNoticeProps {
  code: string;
  text: string;
  onDismiss: () => void;
  actionLabel?: string;
  onAction?: () => void;
}

/**
 * Compact inline notice blending with the composer surfaces: a neutral card
 * matching the "switch to chat" pill, with a small red exclamation accent.
 */
function ErrorNotice({ code, text, onDismiss, actionLabel, onAction }: ErrorNoticeProps) {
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
      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-neutral-300 bg-white px-2.5 text-[11px] font-medium text-neutral-700 transition-colors hover:bg-neutral-100 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
        >
          <RotateCw size={12} aria-hidden="true" />
          {actionLabel}
        </button>
      ) : null}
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
  audioInterrupted?: boolean;
  backgroundInterrupted?: boolean;
  /** Automatic reconnect attempt after an unexpected socket drop. */
  autoReconnecting?: boolean;
  /** Smoothed 0..1 level for the orb animation. */
  audioLevel?: number;
  /** Browser can prompt for an output device (AudioContext.setSinkId). */
  outputDeviceSelectable?: boolean;
  onSelectOutputDevice?: () => void;
  pushToTalk?: boolean;
  /** Server `ready.ptt` capability; hides the mode toggle when disabled. */
  pttAvailable?: boolean;
  pttActive?: boolean;
  onResumeAudio?: () => void;
  onReconnect?: () => void;
  onStart?: () => void;
  onTogglePttMode?: () => void;
  onPttStart?: () => void;
  onPttEnd?: () => void;
}

/** Errors that a manual retry cannot fix; they stay informational. */
const NON_RETRYABLE_ERROR_CODES = new Set([
  'insecure_context',
  'not_connected',
  'audio_unsupported',
  'unauthorized',
  'voice_disabled',
]);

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
  audioInterrupted = false,
  backgroundInterrupted = false,
  autoReconnecting = false,
  audioLevel = 0,
  outputDeviceSelectable = false,
  onSelectOutputDevice,
  pushToTalk = false,
  pttAvailable = true,
  pttActive = false,
  onResumeAudio,
  onReconnect,
  onStart,
  onTogglePttMode,
  onPttStart,
  onPttEnd,
}: VoiceCallSurfaceProps) {
  const { t } = useTranslation('common');
  const active = status !== 'idle';
  const orbState = resolveVoiceOrbState(status, voiceState, autoReconnecting);
  const labelKey = statusLabelKey(status, voiceState, autoReconnecting);
  const statusLabel = t(labelKey);
  const errorText = autoReconnecting
    ? t('voice.reconnecting')
    : error
      ? t(`voice.errors.${error.code}`, {
          defaultValue: error.message || t('voice.errors.unknown'),
        })
      : '';
  const canReconnect =
    !autoReconnecting &&
    Boolean(error) &&
    Boolean(onReconnect) &&
    (error?.code === 'connection_lost' || error?.code === 'connection_failed');
  const canStart =
    !autoReconnecting &&
    error !== null &&
    onStart !== undefined &&
    !canReconnect &&
    !NON_RETRYABLE_ERROR_CODES.has(error.code);
  // Only a recoverable connection loss can still own a server-side call in
  // its reconnect grace; offering Hang up lets the user abandon it explicitly
  // (and clears any preserved callId) before starting a fresh call.
  const canHangUpIdle = !autoReconnecting && Boolean(error) && !active && canReconnect;
  const reconnectLabel = t('voice.reconnect');
  const retryLabel = t('voice.retry');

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
      <VolumeX size={17} aria-hidden="true" />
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
        <div className="pointer-events-auto flex min-w-0 items-center gap-1">
          {active && outputDeviceSelectable && onSelectOutputDevice ? (
            <button
              type="button"
              onClick={onSelectOutputDevice}
              aria-label={t('voice.outputDevice')}
              title={t('voice.outputDevice')}
              className="no-min-tap inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-neutral-200 bg-neutral-50 text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700 dark:hover:text-neutral-100"
            >
              <Speaker size={12} className="shrink-0" aria-hidden="true" />
            </button>
          ) : null}
          {active && pttAvailable && onTogglePttMode ? (
            <button
              type="button"
              onClick={onTogglePttMode}
              aria-label={pushToTalk ? t('voice.pushToTalkOn') : t('voice.pushToTalk')}
              aria-pressed={pushToTalk}
              title={pushToTalk ? t('voice.pushToTalkOn') : t('voice.pushToTalk')}
              className={`no-min-tap inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${
                pushToTalk
                  ? 'border-amber-400 bg-amber-100 text-amber-900 dark:border-amber-500 dark:bg-amber-500/20 dark:text-amber-200'
                  : 'border-neutral-200 bg-neutral-50 text-neutral-600 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700'
              }`}
            >
              <Hand size={12} className="shrink-0" aria-hidden="true" />
              <span className="hidden whitespace-nowrap sm:inline">
                {pushToTalk ? t('voice.pushToTalkOn') : t('voice.pushToTalk')}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onBackToChat}
            aria-label={t('voice.backToChat')}
            title={t('voice.backToChat')}
            className="no-min-tap inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-neutral-200 bg-neutral-50 px-2 text-[11px] font-medium text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700 dark:hover:text-neutral-100"
          >
            <MessageSquare size={12} className="shrink-0" aria-hidden="true" />
            <span className="hidden whitespace-nowrap sm:inline">{t('voice.backToChat')}</span>
          </button>
        </div>
      </div>

      <span className="sr-only" aria-live="polite">
        {statusLabel}
        {active && muted ? ` · ${t('voice.muted')}` : ''}
      </span>

      {!error && active && (audioInterrupted || backgroundInterrupted) ? (
        <div
          role="status"
          className="absolute left-1/2 top-8 z-20 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] leading-4 text-amber-900 shadow-sm dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-100"
        >
          <AlertCircle size={13} className="shrink-0" aria-hidden="true" />
          <span className="whitespace-nowrap">
            {audioInterrupted ? t('voice.audioInterrupted') : t('voice.foregroundWarning')}
          </span>
          {audioInterrupted && onResumeAudio ? (
            <button
              type="button"
              onClick={onResumeAudio}
              onPointerDown={() => onResumeAudio()}
              className="rounded-full border border-amber-300 bg-white/70 px-2 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-white dark:border-amber-400/50 dark:bg-amber-950/40 dark:text-amber-100"
            >
              {t('voice.resumeAudio')}
            </button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        active ? (
          <div className="flex min-h-0 flex-1 items-center justify-center gap-3 px-3 pb-2 pt-7 sm:gap-4 sm:px-4">
            <VoiceOrb
              compact
              status={status}
              voiceState={voiceState}
              muted={muted}
              autoReconnecting={autoReconnecting}
              level={audioLevel}
              label={statusLabel}
            />
            <div className="flex min-w-0 max-w-[20rem] flex-1 flex-col gap-2">
              <ErrorNotice
                code={error.code}
                text={errorText}
                onDismiss={onDismissError}
                {...(canReconnect ? { actionLabel: reconnectLabel, onAction: onReconnect } : {})}
              />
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
              autoReconnecting={autoReconnecting}
              level={audioLevel}
              label={statusLabel}
            />
            <div className="flex min-w-0 max-w-[20rem] flex-1 flex-col gap-2">
              <ErrorNotice
                code={error.code}
                text={errorText}
                onDismiss={onDismissError}
                {...(canReconnect
                  ? { actionLabel: reconnectLabel, onAction: onReconnect }
                  : canStart
                    ? { actionLabel: retryLabel, onAction: onStart }
                    : {})}
              />
              {canHangUpIdle ? (
                <div className="flex items-center gap-1.5">{hangupButton}</div>
              ) : null}
            </div>
          </div>
        )
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-3 px-3 sm:gap-5">
          {active && muteButton}
          {active && pushToTalk ? (
            <button
              type="button"
              aria-label={pttActive ? t('voice.releaseToSend') : t('voice.holdToTalk')}
              aria-pressed={pttActive}
              title={pttActive ? t('voice.releaseToSend') : t('voice.holdToTalk')}
              onPointerDown={(event) => {
                try {
                  event.currentTarget.setPointerCapture?.(event.pointerId);
                } catch (err) {
                  console.warn('[voice] hold setPointerCapture failed', err);
                }
                onPttStart?.();
              }}
              onPointerUp={() => onPttEnd?.()}
              onPointerCancel={() => {
                // Browser/gesture interruption (system gesture, scroll, focus
                // loss) cancels the hold without a pointerup.
                onPttEnd?.();
              }}
              onPointerLeave={(event) => {
                // pointerleave is not a reliable release while holding. On
                // touch/PWA the browser fires it spuriously with the finger
                // still down (implicit + explicit pointer capture, a small
                // slide, or the orb re-rendering); ending here cut holds at
                // <1s even while the finger remains pressed.
                // Real releases arrive via pointerup and interruptions via
                // pointercancel / lostpointercapture / blur / keyup, so ignore
                // leave while the hold is active, a button is still pressed,
                // or the pointer is captured.
                if (
                  pttActive ||
                  event.buttons !== 0 ||
                  event.currentTarget.hasPointerCapture?.(event.pointerId)
                ) {
                  return;
                }
                onPttEnd?.();
              }}
              onLostPointerCapture={() => onPttEnd?.()}
              onBlur={() => onPttEnd?.()}
              onKeyDown={(event) => {
                if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
                  event.preventDefault();
                  onPttStart?.();
                }
              }}
              onKeyUp={(event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                  event.preventDefault();
                  onPttEnd?.();
                }
              }}
              onContextMenu={(event) => event.preventDefault()}
              className={`inline-flex touch-none select-none items-center justify-center rounded-full p-1 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${
                pttActive ? 'bg-amber-200 dark:bg-amber-500/30' : ''
              }`}
            >
              <VoiceOrb
                compact
                decorative
                status={status}
                voiceState={voiceState}
                muted={muted}
                autoReconnecting={autoReconnecting}
                level={audioLevel}
                label={pttActive ? t('voice.releaseToSend') : t('voice.holdToTalk')}
              />
            </button>
          ) : (
            <VoiceOrb
              compact
              status={status}
              voiceState={voiceState}
              muted={muted}
              autoReconnecting={autoReconnecting}
              level={audioLevel}
              label={statusLabel}
            />
          )}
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
      audioInterrupted={voice.audioInterrupted}
      backgroundInterrupted={voice.backgroundInterrupted}
      autoReconnecting={voice.autoReconnecting}
      audioLevel={voice.audioLevel}
      outputDeviceSelectable={voice.outputDeviceSelectable}
      onSelectOutputDevice={() => {
        voice.selectOutputDevice().catch((err) => {
          console.warn('[voice] output device selection failed', err);
        });
      }}
      pushToTalk={voice.pushToTalk}
      pttAvailable={voice.pttAvailable}
      pttActive={voice.pttActive}
      onResumeAudio={() => {
        voice.resumeAudio().catch(() => {
          /* still needs a user gesture */
        });
      }}
      onReconnect={() => {
        voice.reconnect().catch(() => {
          /* surface error already set */
        });
      }}
      onStart={ui.startCall}
      onTogglePttMode={() => voice.setPushToTalk(!voice.pushToTalk)}
      onPttStart={voice.pttStart}
      onPttEnd={voice.pttEnd}
    />
  );
}
