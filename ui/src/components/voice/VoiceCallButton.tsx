import { useEffect, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Loader2, Mic, MicOff, Phone, PhoneOff, Send, X } from 'lucide-react';
import { apiRequestShared } from '../../utils/api';
import { useVoiceSession, type VoiceSessionStatus } from '../../lib/voice/useVoiceSession';
import type { VoiceServerState } from '../../lib/voice/protocol';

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
 * Voice call trigger + floating call panel.
 *
 * Visibility is gated by `GET /api/voice/status` (`{ enabled }`); any fetch
 * failure keeps the button hidden so an unconfigured gateway looks unchanged.
 * The panel lives in a portal so mounting it does not change the composer
 * layout, and the chat transcript update still comes from the existing
 * `/chat/stream` refetch/WS path — this component never renders messages.
 */
export default function VoiceCallButton({ projectId, sessionId }: VoiceCallButtonProps) {
  const { t } = useTranslation('common');
  const [enabled, setEnabled] = useState(false);
  const [vad, setVad] = useState<{ endpointSilenceMs?: number; minSpeechMs?: number }>({});
  const [text, setText] = useState('');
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

  useEffect(() => {
    if (voice.status === 'idle') setText('');
  }, [voice.status]);

  if (!enabled || !projectId || !sessionId) return null;

  const active = voice.status !== 'idle';
  const panelVisible = active || voice.error !== null;
  const labelKey = statusLabelKey(voice.status, voice.voiceState);
  const errorText = voice.error
    ? t(`voice.errors.${voice.error.code}`, {
        defaultValue: voice.error.message || t('voice.errors.unknown'),
      })
    : '';
  const transcript = voice.asrPartial || voice.asrFinal;

  const handleTrigger = () => {
    if (voice.status === 'idle') {
      void voice.start();
    } else {
      voice.hangup();
    }
  };

  const handleTextSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (voice.sendText(text)) setText('');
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
            className="fixed left-1/2 top-[calc(env(safe-area-inset-top,0px)+0.75rem)] z-50 w-[min(44rem,calc(100vw-1.5rem))] -translate-x-1/2 rounded-2xl border border-neutral-200 bg-white/95 p-3 shadow-2xl backdrop-blur dark:border-neutral-700 dark:bg-neutral-900/95"
          >
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex h-2.5 w-2.5 shrink-0 rounded-full ${
                  active
                    ? voice.muted
                      ? 'bg-amber-500'
                      : 'animate-pulse bg-red-500'
                    : 'bg-neutral-400'
                }`}
              />
              <span
                aria-live="polite"
                className="min-w-0 flex-1 truncate text-xs font-medium text-neutral-700 dark:text-neutral-200"
              >
                {t(labelKey)}
                {active && voice.muted ? ` · ${t('voice.muted')}` : ''}
              </span>
              {active && (
                <>
                  <button
                    type="button"
                    onClick={voice.toggleMute}
                    aria-label={voice.muted ? t('voice.unmute') : t('voice.mute')}
                    title={voice.muted ? t('voice.unmute') : t('voice.mute')}
                    className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition-colors ${
                      voice.muted
                        ? 'border-amber-500 bg-amber-500 text-white dark:border-amber-400 dark:bg-amber-400 dark:text-neutral-900'
                        : 'border-transparent text-neutral-500 hover:bg-neutral-200 hover:text-neutral-700 dark:text-neutral-400 dark:hover:bg-neutral-700 dark:hover:text-neutral-200'
                    }`}
                  >
                    {voice.muted ? <MicOff size={15} /> : <Mic size={15} />}
                  </button>
                  <button
                    type="button"
                    onClick={voice.hangup}
                    aria-label={t('voice.hangup')}
                    title={t('voice.hangup')}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-red-500 bg-red-500 text-white transition-colors hover:border-red-600 hover:bg-red-600 dark:border-red-400 dark:bg-red-400 dark:hover:bg-red-500"
                  >
                    <PhoneOff size={15} />
                  </button>
                </>
              )}
            </div>

            {(transcript || voice.caption) && (
              <div
                aria-live="polite"
                className="mt-2 space-y-1 rounded-xl bg-neutral-50 px-2.5 py-2 text-xs dark:bg-neutral-800/70"
              >
                {transcript && (
                  <p className="break-words text-neutral-500 dark:text-neutral-400">
                    <span className="me-1 font-medium">{t('voice.transcript')}</span>
                    {transcript}
                  </p>
                )}
                {voice.caption && (
                  <p className="break-words text-neutral-800 dark:text-neutral-100">
                    <span className="me-1 font-medium text-neutral-500 dark:text-neutral-400">
                      {t('voice.caption')}
                    </span>
                    {voice.caption}
                  </p>
                )}
              </div>
            )}

            {voice.error && (
              <div
                role="alert"
                className="mt-2 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-200"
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
              <form onSubmit={handleTextSubmit} className="mt-2 flex items-center gap-1.5">
                <input
                  type="text"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  disabled={voice.status !== 'active'}
                  placeholder={t('voice.textPlaceholder')}
                  aria-label={t('voice.textPlaceholder')}
                  className="min-w-0 flex-1 rounded-lg border border-neutral-300 bg-white px-2.5 py-1.5 text-xs text-neutral-900 placeholder:text-neutral-400 focus:border-neutral-400 focus:outline-none disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100 dark:focus:border-neutral-500"
                />
                <button
                  type="submit"
                  disabled={!text.trim() || voice.status !== 'active'}
                  aria-label={t('voice.send')}
                  title={t('voice.send')}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-500 text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-30 dark:bg-blue-400 dark:hover:bg-blue-500"
                >
                  <Send size={14} />
                </button>
              </form>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
