import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pause, Play } from 'lucide-react';
import type { MessageVoiceAudio } from '../../types/session';
import { getToken } from '../../utils/api';

/**
 * Compact voice bar for historical voice-turn messages.
 *
 * The audio itself is a hidden WAV element; the visible control is a waveform
 * pill with play/pause and duration. Audio URLs come from the API token-free;
 * the WebUI token rides in the query string because `<audio>` cannot set an
 * Authorization header (same pattern as `/api/files/serve` images).
 */

const WAVEFORM_HEIGHTS = [
  7, 11, 16, 10, 19, 24, 15, 9, 13, 21, 17, 11, 8, 14, 22, 18, 12, 9, 16, 20, 13, 10, 17, 8,
];

export function resolveVoiceAudioUrl(url: string): string {
  if (!url.startsWith('/api/')) return url;
  const token = getToken();
  if (!token || url.includes('token=')) return url;
  return url.includes('?')
    ? `${url}&token=${encodeURIComponent(token)}`
    : `${url}?token=${encodeURIComponent(token)}`;
}

export function formatVoiceTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const total = Math.floor(safe);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function Waveform({ playing, active }: { playing: boolean; active?: boolean }) {
  return (
    <div
      className={`voice-bar-wave flex h-full items-center gap-[2px] ${playing ? 'is-playing' : ''}`}
    >
      {WAVEFORM_HEIGHTS.map((height, i) => (
        <span
          key={i}
          className={`voice-bar w-[2px] shrink-0 rounded-full ${
            active ? 'bg-blue-500 dark:bg-blue-400' : 'bg-neutral-400 dark:bg-neutral-500'
          }`}
          style={{
            height: `${height}px`,
            animationDelay: `${(i % 7) * 0.08}s`,
          }}
        />
      ))}
    </div>
  );
}

interface VoiceMessagePlayerProps {
  audio: MessageVoiceAudio;
  role: 'user' | 'assistant';
}

export default function VoiceMessagePlayer({ audio, role }: VoiceMessagePlayerProps) {
  const { t } = useTranslation('common');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(
    audio.durationMs && audio.durationMs > 0 ? audio.durationMs / 1000 : 0,
  );

  useEffect(() => {
    setPlaying(false);
    setCurrent(0);
    setDuration(audio.durationMs && audio.durationMs > 0 ? audio.durationMs / 1000 : 0);
  }, [audio.url, audio.durationMs]);

  const progress = duration > 0 ? Math.max(0, Math.min(1, current / duration)) : 0;
  const src = resolveVoiceAudioUrl(audio.url);
  const label = playing ? t('voice.pause') : t('voice.play');

  const toggle = () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      el.pause();
      return;
    }
    if (el.ended || (duration > 0 && el.currentTime >= duration - 0.05)) {
      el.currentTime = 0;
      setCurrent(0);
    }
    try {
      Promise.resolve(el.play()).catch(() => {
        setPlaying(false);
      });
    } catch {
      setPlaying(false);
    }
  };

  return (
    <div
      data-role={role}
      className="voice-message-bar inline-flex max-w-full items-center gap-2.5 rounded-full border border-neutral-200 bg-white/80 px-2.5 py-1.5 text-neutral-700 shadow-sm dark:border-neutral-700 dark:bg-neutral-900/70 dark:text-neutral-200"
    >
      <button
        type="button"
        onClick={toggle}
        aria-label={label}
        title={label}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-neutral-900 text-white transition-colors hover:bg-neutral-700 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
      >
        {playing ? (
          <Pause size={12} fill="currentColor" />
        ) : (
          <Play size={12} fill="currentColor" className="translate-x-[1px]" />
        )}
      </button>
      <div className="relative h-6 min-w-[96px] flex-1 overflow-hidden" aria-hidden="true">
        <div className="absolute inset-0 opacity-35">
          <Waveform playing={false} />
        </div>
        <div
          className="absolute inset-0"
          style={{ clipPath: `inset(0 ${Math.round((1 - progress) * 100)}% 0 0)` }}
        >
          <Waveform playing={playing} active />
        </div>
      </div>
      <span className="shrink-0 tabular-nums text-[11px] leading-none text-neutral-400 dark:text-neutral-500">
        {formatVoiceTime(duration)}
      </span>
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        className="hidden"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          setCurrent(el.currentTime);
          if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrent(0);
        }}
        onError={() => {
          setPlaying(false);
        }}
      />
    </div>
  );
}
