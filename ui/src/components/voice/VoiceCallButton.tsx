import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Loader2, Mic, MicOff, Phone, PhoneOff, X } from 'lucide-react';
import { apiRequestShared } from '../../utils/api';
import { useVoiceSession, type VoiceSessionStatus } from '../../lib/voice/useVoiceSession';
import type { VoiceServerState } from '../../lib/voice/protocol';
import VoiceOrb from './VoiceOrb';

interface VoiceCallButtonProps {
  projectId?: string;
  sessionId?: string;
}

function statusLabelKey(status: VoiceSessionStatus, voiceState: VoiceServerState | null): string {
  if (status === 'starting') return 'voice.status.connecting';
  if (status === 'active') return `voice.status.${voiceState ?? 'connecting'}`;
  return 'voice.status.idle';
}

/**
 * Voice call trigger + minimal floating call panel.
 *
 * The panel intentionally shows only an animated voice orb and the mute /
 * hangup controls — no transcript, captions, or text fallback. Chat approval
 * and question cards stay visible underneath. Visibility is gated by
 * `GET /api/voice/status` (`{ enabled }`); a failed fetch keeps the button
 * hidden so an unconfigured gateway looks unchanged.
 */
export default function VoiceCallButton({ projectId, sessionId }: VoiceCallButtonProps) {
  const { t } = useTranslation('common');
  const [enabled, setEnabled] = useState(false);
  const [vad, setVad] = useState<{ endpointSilenceMs?: number; minSpeechMs?: number }>({});
  const voice = useVoiceSession({ projectId, sessionId, ...vad });

  useEffect(() => {
    let cancelled = false;
    apiRequestShared<{
      enabled?: boolean;
      capabilities?: { endpointSilenceMs?: number; minSpeechMs?: number };
    }>('/api/voice/status')
      .then((data) => {
        if (cancelled) return;
        setEnabled(data?.enabled === true);
        const caps = data?.capabilities;
        setVad({
          ...(typeof caps?.endpointSilenceMs === 'number' && caps.endpointSilenceMs > 0
            ? { endpointSilenceMs: caps.endpointSilenceMs }
            : {}),
          ...(typeof caps?.minSpeechMs === 'number' && caps.minSpeechMs > 0
            ? { minSpeechMs: caps.minSpeechMs }
            : {}),
        });
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!enabled || !projectId || !sessionId) return null;

  const active = voice.status !== 'idle';
  const panelVisible = active || voice.error !== null;
  const labelKey = statusLabelKey(voice.status, voice.voiceState);
  const errorText = voice.error
    ? t(`voice.errors.${voice.error.code}`, {
        defaultValue: voice.error.message || t('voice.errors.unknown'),
      })
    : '';
  const statusLabel = t(labelKey);

  const handleTrigger = () => {
    if (voice.status === 'idle') {
      void voice.start();
    } else {
      voice.hangup();
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleTrigger}
        aria-label={active ? t('voice.hangup') : t('voice.start')}
        title={active ? t('voice.hangup') : t('voice.start')}
        className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition-colors ${
          active
            ? 'border-red-500 bg-red-500 text-white hover:border-red-600 hover:bg-red-600 dark:border-red-400 dark:bg-red-400 dark:hover:bg-red-500'
            : 'border-transparent text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-neutral-700 dark:hover:text-neutral-200'
        }`}
      >
        {voice.status === 'starting' ? (
          <Loader2 size={15} className="animate-spin" />
        ) : active ? (
          <PhoneOff size={15} />
        ) : (
          <Phone size={15} />
        )}
      </button>

      {panelVisible &&
        createPortal(
          <div
            role="dialog"
            aria-label={t('voice.panelTitle')}
            className="fixed left-1/2 top-[calc(env(safe-area-inset-top,0px)+1rem)] z-50 -translate-x-1/2"
          >
            <div className="flex flex-col items-center gap-3 rounded-[32px] border border-white/10 bg-neutral-950/90 px-6 py-5 text-white shadow-2xl backdrop-blur-xl dark:border-neutral-700/70 dark:bg-neutral-900/95">
              <VoiceOrb
                status={voice.status}
                voiceState={voice.voiceState}
                muted={voice.muted}
                label={statusLabel}
              />
              <span className="sr-only" aria-live="polite">
                {statusLabel}
                {active && voice.muted ? ` · ${t('voice.muted')}` : ''}
              </span>

              {voice.error && (
                <div
                  role="alert"
                  className="flex max-w-[16rem] items-start gap-2 rounded-2xl bg-red-500/15 px-3 py-2 text-[11px] leading-4 text-red-100"
                >
                  <span className="min-w-0 flex-1 break-words">{errorText}</span>
                  <button
                    type="button"
                    onClick={voice.dismissError}
                    aria-label={t('voice.dismiss')}
                    title={t('voice.dismiss')}
                    className="shrink-0 opacity-70 transition-opacity hover:opacity-100"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}

              {active && (
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={voice.toggleMute}
                    disabled={voice.status !== 'active'}
                    aria-label={voice.muted ? t('voice.unmute') : t('voice.mute')}
                    aria-pressed={voice.muted}
                    title={voice.muted ? t('voice.unmute') : t('voice.mute')}
                    className={`inline-flex h-11 w-11 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                      voice.muted
                        ? 'bg-amber-400 text-neutral-950 hover:bg-amber-300'
                        : 'bg-white/10 text-white hover:bg-white/20'
                    }`}
                  >
                    {voice.muted ? <MicOff size={18} /> : <Mic size={18} />}
                  </button>
                  <button
                    type="button"
                    onClick={voice.hangup}
                    aria-label={t('voice.hangup')}
                    title={t('voice.hangup')}
                    className="inline-flex h-11 w-11 items-center justify-center rounded-full bg-red-500 text-white transition-colors hover:bg-red-600"
                  >
                    <PhoneOff size={18} />
                  </button>
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
