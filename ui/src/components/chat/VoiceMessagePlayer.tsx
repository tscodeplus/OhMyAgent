import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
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
 *
 * The waveform doubles as a seek track: dragging it with a mouse or finger
 * scrubs the position and shows a vertical cursor at the drag point (no native
 * range input / scrollbar).
 */

const WAVEFORM_PATTERN = [
  7, 11, 16, 10, 19, 24, 15, 9, 13, 21, 17, 11, 8, 14, 22, 18, 12, 9, 16, 20, 13, 10, 17, 8,
];

// Waveform width is piecewise so every range reads clearly on a phone:
//   0–30s   linear 26px → 132px (a 2s clip is visibly much shorter than 15s)
//   30s–30m log-curve 132px → 210px (10m still shorter than 30m)
// Bar count follows width at 2px bar + 2px gap steps.
const MIN_WAVEFORM_WIDTH = 26;
const MAX_WAVEFORM_WIDTH = 210;
const WAVEFORM_SHORT_END_SECONDS = 30;
const WAVEFORM_SHORT_END_WIDTH = 132;
const WAVEFORM_SCALE_MAX_SECONDS = 30 * 60;
const WAVEFORM_BAR_STEP = 4;

function waveformBarCount(durationSeconds: number): number {
  if (!(Number.isFinite(durationSeconds) && durationSeconds > 0)) return 24;
  const capped = Math.min(durationSeconds, WAVEFORM_SCALE_MAX_SECONDS);
  let targetWidth: number;
  if (capped <= WAVEFORM_SHORT_END_SECONDS) {
    targetWidth =
      MIN_WAVEFORM_WIDTH +
      (capped / WAVEFORM_SHORT_END_SECONDS) * (WAVEFORM_SHORT_END_WIDTH - MIN_WAVEFORM_WIDTH);
  } else {
    const ratio =
      Math.log1p((capped - WAVEFORM_SHORT_END_SECONDS) / WAVEFORM_SHORT_END_SECONDS) /
      Math.log1p(
        (WAVEFORM_SCALE_MAX_SECONDS - WAVEFORM_SHORT_END_SECONDS) / WAVEFORM_SHORT_END_SECONDS,
      );
    targetWidth =
      WAVEFORM_SHORT_END_WIDTH + ratio * (MAX_WAVEFORM_WIDTH - WAVEFORM_SHORT_END_WIDTH);
  }
  const bars = Math.round((targetWidth + 2) / WAVEFORM_BAR_STEP);
  return Math.max(8, Math.min(53, bars));
}

function waveformHeights(count: number): number[] {
  if (count === WAVEFORM_PATTERN.length) return WAVEFORM_PATTERN;
  return Array.from({ length: count }, (_, i) => {
    const index = Math.round((i * (WAVEFORM_PATTERN.length - 1)) / Math.max(1, count - 1));
    return WAVEFORM_PATTERN[index] ?? 8;
  });
}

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

function Waveform({
  playing,
  active,
  count,
}: {
  playing: boolean;
  active?: boolean;
  count: number;
}) {
  return (
    <div
      className={`voice-bar-wave flex h-full items-center gap-[2px] ${playing ? 'is-playing' : ''}`}
    >
      {waveformHeights(count).map((height, i) => (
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
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [duration, setDuration] = useState(
    audio.durationMs && audio.durationMs > 0 ? audio.durationMs / 1000 : 0,
  );

  useEffect(() => {
    draggingRef.current = false;
    setDragRatio(null);
    setPlaying(false);
    setCurrent(0);
    setDuration(audio.durationMs && audio.durationMs > 0 ? audio.durationMs / 1000 : 0);
  }, [audio.url, audio.durationMs]);

  const progress = duration > 0 ? Math.max(0, Math.min(1, current / duration)) : 0;
  const shownProgress = dragRatio ?? progress;
  const dragging = dragRatio !== null;
  const totalTimeText = formatVoiceTime(duration);
  const shownTimeText =
    dragging && duration > 0 ? formatVoiceTime(dragRatio * duration) : totalTimeText;
  const timeSlotWidth = `${Math.max(1, totalTimeText.length)}ch`;
  const barCount = waveformBarCount(duration);
  const trackWidth = `${barCount * WAVEFORM_BAR_STEP - 2}px`;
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

  const seekToRatio = (ratio: number) => {
    const el = audioRef.current;
    const total = duration > 0 ? duration : el && Number.isFinite(el.duration) ? el.duration : 0;
    if (total <= 0) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    const time = clamped * total;
    if (el) {
      try {
        el.currentTime = time;
      } catch {
        // Some test doubles expose currentTime as read-only; the visual state
        // still tracks the drag position.
      }
    }
    setCurrent(time);
  };

  const ratioFromClientX = (clientX: number): number => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const ratio = ratioFromClientX(e.clientX);
    draggingRef.current = true;
    setDragRatio(ratio);
    seekToRatio(ratio);
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic events in tests have no active pointer to capture.
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const ratio = ratioFromClientX(e.clientX);
    setDragRatio(ratio);
    seekToRatio(ratio);
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const ratio = ratioFromClientX(e.clientX);
    setDragRatio(null);
    seekToRatio(ratio);
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release failures from synthetic pointers.
    }
  };

  const handlePointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragRatio(null);
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release failures from synthetic pointers.
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    let next = progress;
    if (e.key === 'ArrowRight') next = progress + 0.05;
    else if (e.key === 'ArrowLeft') next = progress - 0.05;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 1;
    else return;
    e.preventDefault();
    seekToRatio(next);
  };

  return (
    <div
      data-role={role}
      className="voice-message-bar inline-flex max-w-full items-center gap-2.5 overflow-hidden rounded-full border border-neutral-200 bg-white/80 px-2.5 py-1.5 text-neutral-700 shadow-sm dark:border-neutral-700 dark:bg-neutral-900/70 dark:text-neutral-200"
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
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={t('voice.seek')}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(Math.min(current, duration))}
        aria-valuetext={`${formatVoiceTime(current)} / ${formatVoiceTime(duration)}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onKeyDown={handleKeyDown}
        style={{ width: trackWidth }}
        className="relative h-6 min-w-[32px] shrink cursor-pointer touch-none select-none overflow-hidden rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-blue-500"
      >
        <div className="pointer-events-none absolute inset-0 opacity-35">
          <Waveform playing={false} count={barCount} />
        </div>
        <div
          className="pointer-events-none absolute inset-0"
          style={{ clipPath: `inset(0 ${Math.round((1 - shownProgress) * 100)}% 0 0)` }}
        >
          <Waveform playing={playing} active count={barCount} />
        </div>
        {dragRatio !== null && (
          <span
            data-testid="voice-drag-cursor"
            className="pointer-events-none absolute top-0 bottom-0 w-[1.5px] -translate-x-1/2 rounded-full bg-blue-500 dark:bg-blue-400"
            style={{ left: `${dragRatio * 100}%` }}
          />
        )}
      </div>
      <span
        data-testid="voice-time"
        className={`inline-block shrink-0 whitespace-nowrap text-right tabular-nums text-[11px] leading-none ${
          dragging ? 'text-blue-500 dark:text-blue-400' : 'text-neutral-400 dark:text-neutral-500'
        }`}
        style={{ width: timeSlotWidth }}
      >
        {shownTimeText}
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
          if (!draggingRef.current) setCurrent(el.currentTime);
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
