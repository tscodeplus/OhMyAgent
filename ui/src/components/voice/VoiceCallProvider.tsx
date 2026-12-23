import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { apiRequestShared } from '../../utils/api';
import {
  useVoiceSession,
  type VoiceSessionController,
  type VoiceSessionStatus,
} from '../../lib/voice/useVoiceSession';
import type { VoiceServerState } from '../../lib/voice/protocol';

export interface VoiceCallUi {
  /** Gateway reports voice configured AND a session is available. */
  enabled: boolean;
  /** Call is starting or active (as opposed to idle). */
  active: boolean;
  /** Call is still opening the microphone/socket. */
  starting: boolean;
  /** The inline voice composer should be shown in place of the chat input. */
  surfaceVisible: boolean;
  status: VoiceSessionStatus;
  voiceState: VoiceServerState | null;
  startCall: () => void;
  showSurface: () => void;
  backToChat: () => void;
  hangUp: () => void;
}

const noop = () => {};
const disabledUi: VoiceCallUi = {
  enabled: false,
  active: false,
  starting: false,
  surfaceVisible: false,
  status: 'idle',
  voiceState: null,
  startCall: noop,
  showSurface: noop,
  backToChat: noop,
  hangUp: noop,
};

const VoiceCallUiContext = createContext<VoiceCallUi>(disabledUi);
const VoiceCallControllerContext = createContext<VoiceSessionController | null>(null);

interface VoiceCallProviderProps {
  projectId?: string;
  sessionId?: string;
  children: ReactNode;
}

/**
 * Owns the single voice-call state machine for the chat page and splits its
 * high-frequency state from the composer-shape state:
 * - `VoiceCallUiContext` changes only on idle/starting/active, errors, and
 *   opening/closing the inline voice composer — ChatInput subscribes here.
 * - `VoiceCallControllerContext` carries live caption/ASR/audio state and is
 *   consumed only by the small inline VoiceCallSurface, so ASR partials do
 *   not re-render the whole composer.
 */
export function VoiceCallProvider({ projectId, sessionId, children }: VoiceCallProviderProps) {
  const [available, setAvailable] = useState(false);
  const [vad, setVad] = useState<{
    endpointSilenceMs?: number;
    minSpeechMs?: number;
    uplinkPrerollMs?: number;
    vadLocation?: 'server' | 'client';
    uplinkMode?: 'continuous' | 'gated';
    ptt?: boolean;
  }>({});
  const [surfaceOpen, setSurfaceOpen] = useState(false);
  const voice = useVoiceSession({ projectId, sessionId, ...vad });

  useEffect(() => {
    let cancelled = false;
    apiRequestShared<{
      enabled?: boolean;
      capabilities?: {
        endpointSilenceMs?: number;
        minSpeechMs?: number;
        uplinkPrerollMs?: number;
        vadLocation?: 'server' | 'client';
        uplinkMode?: 'continuous' | 'gated';
        ptt?: boolean;
      };
    }>('/api/voice/status')
      .then((data) => {
        if (cancelled) return;
        setAvailable(data?.enabled === true);
        const caps = data?.capabilities;
        setVad({
          ...(typeof caps?.endpointSilenceMs === 'number' && caps.endpointSilenceMs > 0
            ? { endpointSilenceMs: caps.endpointSilenceMs }
            : {}),
          ...(typeof caps?.minSpeechMs === 'number' && caps.minSpeechMs >= 0
            ? { minSpeechMs: caps.minSpeechMs }
            : {}),
          ...(typeof caps?.uplinkPrerollMs === 'number' && caps.uplinkPrerollMs >= 0
            ? { uplinkPrerollMs: caps.uplinkPrerollMs }
            : {}),
          ...(caps?.vadLocation === 'server' || caps?.vadLocation === 'client'
            ? { vadLocation: caps.vadLocation }
            : {}),
          ...(caps?.uplinkMode === 'continuous' || caps?.uplinkMode === 'gated'
            ? { uplinkMode: caps.uplinkMode }
            : {}),
          ...(typeof caps?.ptt === 'boolean' ? { ptt: caps.ptt } : {}),
        });
      })
      .catch(() => {
        if (!cancelled) setAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, sessionId]);

  const enabled = available && Boolean(projectId && sessionId);
  const active = voice.status !== 'idle';
  const starting = voice.status === 'starting';
  const surfaceVisible = surfaceOpen && (active || voice.error !== null);

  // Clean server-side call.end closes the inline surface automatically; an
  // error keeps it visible so the user can read/dismiss it.
  useEffect(() => {
    if (voice.status === 'idle' && voice.error === null && surfaceOpen) {
      setSurfaceOpen(false);
    }
  }, [voice.status, voice.error, surfaceOpen]);

  const start = voice.start;
  const dismissError = voice.dismissError;
  const hangup = voice.hangup;

  const startCall = useCallback(() => {
    if (!enabled) return;
    setSurfaceOpen(true);
    void start();
  }, [enabled, start]);

  const showSurface = useCallback(() => {
    setSurfaceOpen(true);
  }, []);

  const backToChat = useCallback(() => {
    setSurfaceOpen(false);
    if (voice.status === 'idle') dismissError();
  }, [voice.status, dismissError]);

  const hangUp = useCallback(() => {
    setSurfaceOpen(false);
    hangup();
  }, [hangup]);

  const ui = useMemo<VoiceCallUi>(
    () => ({
      enabled,
      active,
      starting,
      surfaceVisible,
      status: voice.status,
      voiceState: voice.voiceState,
      startCall,
      showSurface,
      backToChat,
      hangUp,
    }),
    [
      enabled,
      active,
      starting,
      surfaceVisible,
      voice.status,
      voice.voiceState,
      startCall,
      showSurface,
      backToChat,
      hangUp,
    ],
  );

  return (
    <VoiceCallControllerContext.Provider value={voice}>
      <VoiceCallUiContext.Provider value={ui}>{children}</VoiceCallUiContext.Provider>
    </VoiceCallControllerContext.Provider>
  );
}

export function useVoiceCallUi(): VoiceCallUi {
  return useContext(VoiceCallUiContext);
}

export function useVoiceCallController(): VoiceSessionController | null {
  return useContext(VoiceCallControllerContext);
}
