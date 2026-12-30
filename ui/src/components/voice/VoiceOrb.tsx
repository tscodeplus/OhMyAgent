import type { CSSProperties } from 'react';
import { Loader2, Mic, Volume2, VolumeX } from 'lucide-react';
import type { VoiceServerState } from '../../lib/voice/protocol';
import type { VoiceSessionStatus } from '../../lib/voice/useVoiceSession';

export type VoiceOrbState =
  'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'waiting_user';

export function resolveVoiceOrbState(
  status: VoiceSessionStatus,
  voiceState: VoiceServerState | null,
  autoReconnecting = false,
): VoiceOrbState {
  // Idle means no call is connected: render a static idle orb rather than the
  // animated "connecting" one, which contradicted the "Not connected" label.
  // An automatic reconnect attempt is still connecting, so show the spinner.
  if (status === 'idle') return autoReconnecting ? 'connecting' : 'idle';
  if (status === 'starting') return 'connecting';
  // Local output mute never changes the orb state/color: the user can still
  // speak (green listening) and the assistant still speaks silently (blue
  // speaking with a muted speaker glyph).
  return voiceState ?? 'connecting';
}

function OrbStateIcon({ state, outputMuted }: { state: VoiceOrbState; outputMuted: boolean }) {
  const common = {
    className: 'voice-orb-icon',
    'aria-hidden': true as const,
    strokeWidth: 2.1,
  };
  if (state === 'connecting') {
    return (
      <Loader2
        {...common}
        className="voice-orb-icon voice-orb-icon-spin"
        data-orb-icon="connecting"
      />
    );
  }
  if (state === 'listening') return <Mic {...common} data-orb-icon="mic" />;
  if (state === 'speaking') {
    return outputMuted ? (
      <VolumeX {...common} data-orb-icon="speaker-muted" />
    ) : (
      <Volume2 {...common} data-orb-icon="speaker" />
    );
  }
  // thinking / waiting_user / idle intentionally show no mic/speaker glyph.
  return null;
}

interface VoiceOrbProps {
  status: VoiceSessionStatus;
  voiceState: VoiceServerState | null;
  muted: boolean;
  /** Accessibility label describing the current call state. */
  label: string;
  /** Smaller orb sized to fit inside the inline composer box. */
  compact?: boolean;
  /** Automatic reconnect in progress (renders connecting even while idle). */
  autoReconnecting?: boolean;
  /** Smoothed 0..1 microphone or playback level driving the motion. */
  level?: number;
  /**
   * Purely visual orb inside a control that already carries the accessible
   * name (e.g. the push-to-talk hold button): hidden from the accessibility
   * tree so the nested image does not duplicate or obscure the button label.
   */
  decorative?: boolean;
}

/**
 * Minimal voice-call visual: a breathing orb with ripple rings whose color,
 * motion and mic/speaker/connection glyph follow the call/agent state. No
 * transcript, captions or timers.
 */
export default function VoiceOrb({
  status,
  voiceState,
  muted,
  label,
  compact,
  autoReconnecting = false,
  level = 0,
  decorative = false,
}: VoiceOrbProps) {
  const state = resolveVoiceOrbState(status, voiceState, autoReconnecting);
  const effectiveLevel =
    state === 'listening' || state === 'speaking' ? Math.max(0, Math.min(1, level)) : 0;
  const style = { '--voice-orb-level': effectiveLevel.toFixed(3) } as CSSProperties;
  return (
    <div
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
      data-state={state}
      data-level={effectiveLevel.toFixed(3)}
      style={style}
      className={`voice-orb voice-orb--${state}${compact ? ' voice-orb--compact' : ''}`}
    >
      <span className="voice-orb-ring voice-orb-ring-1" aria-hidden="true" />
      <span className="voice-orb-ring voice-orb-ring-2" aria-hidden="true" />
      <span className="voice-orb-core" aria-hidden="true">
        <OrbStateIcon state={state} outputMuted={muted} />
      </span>
    </div>
  );
}
