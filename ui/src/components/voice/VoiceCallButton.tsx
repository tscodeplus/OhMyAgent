import { useTranslation } from 'react-i18next';
import { Loader2, Phone } from 'lucide-react';
import { useVoiceCallUi } from './VoiceCallProvider';

/**
 * Composer corner button: starts a voice call when idle, and when a call is
 * running in the background (the user switched back to the text composer)
 * reopens the inline voice surface. Hanging up lives on the voice surface.
 * Visibility is gated by `GET /api/voice/status` inside VoiceCallProvider.
 */
export default function VoiceCallButton() {
  const { t } = useTranslation('common');
  const voiceUi = useVoiceCallUi();
  if (!voiceUi.enabled) return null;

  const active = voiceUi.active;
  const label = active ? t('voice.returnToCall') : t('voice.start');

  return (
    <button
      type="button"
      onClick={() => {
        if (active) {
          voiceUi.showSurface();
        } else {
          voiceUi.startCall();
        }
      }}
      aria-label={label}
      aria-pressed={active}
      title={label}
      className={`no-min-tap inline-flex h-7 w-7 items-center justify-center rounded-full border transition-colors ${
        active
          ? 'border-emerald-500 bg-emerald-500 text-white hover:border-emerald-600 hover:bg-emerald-600 dark:border-emerald-400 dark:bg-emerald-400 dark:hover:border-emerald-500 dark:hover:bg-emerald-500'
          : 'border-transparent text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-neutral-700 dark:hover:text-neutral-200'
      }`}
    >
      {voiceUi.starting ? <Loader2 size={15} className="animate-spin" /> : <Phone size={15} />}
    </button>
  );
}
