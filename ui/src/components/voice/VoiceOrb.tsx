import type { VoiceServerState } from '../../lib/voice/protocol';
import type { VoiceSessionStatus } from '../../lib/voice/useVoiceSession';

export type VoiceOrbState =
  'connecting' | 'listening' | 'thinking' | 'speaking' | 'waiting_user' | 'muted';

export function resolveVoiceOrbState(
  status: VoiceSessionStatus,
  voiceState: VoiceServerState | null,
  muted: boolean,
): VoiceOrbState {
  if (status === 'starting') return 'connecting';
  if (muted) return 'muted';
  return voiceState ?? 'connecting';
}

interface VoiceOrbProps {
  status: VoiceSessionStatus;
  voiceState: VoiceServerState | null;
  muted: boolean;
  /** Accessibility label describing the current call state. */
  label: string;
  /** Smaller orb sized to fit inside the inline composer box. */
  compact?: boolean;
}

/**
 * Minimal voice-call visual: a breathing orb with ripple rings whose color
 * and motion follow the call/agent state. No transcript, captions or timers.
 */
export default function VoiceOrb({ status, voiceState, muted, label, compact }: VoiceOrbProps) {
  const state = resolveVoiceOrbState(status, voiceState, muted);
  return (
    <div
      role="img"
      aria-label={label}
      data-state={state}
      className={`voice-orb voice-orb--${state}${compact ? ' voice-orb--compact' : ''}`}
    >
      <span className="voice-orb-ring voice-orb-ring-1" aria-hidden="true" />
      <span className="voice-orb-ring voice-orb-ring-2" aria-hidden="true" />
      <span className="voice-orb-core" aria-hidden="true" />
    </div>
  );
}
