import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
  /** Gateway reports voice configured and a project is selected. */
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
  /** Start a call as soon as the session exists (set when the user tapped the
   *  phone button on the pre-session welcome composer). */
  autoStart?: boolean;
  /** Creates a session for a voice call requested before one exists. The
   *  chat view navigates to it with `autoStart`, since `/ws/voice` requires a
   *  persisted session row. */
  onEnsureSession?: () => void;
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
export function VoiceCallProvider({
  projectId,
  sessionId,
  autoStart = false,
  onEnsureSession,
  children,
}: VoiceCallProviderProps) {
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

  // The trigger is shown whenever voice is configured for the selected
  // project, including the pre-session welcome composer. Starting such a call
  // first creates a session (see `startCall`).
  const enabled = available && Boolean(projectId);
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

  const autoStartedRef = useRef(false);
  // The navigation state that requested the call must not survive a reload.
  useEffect(() => {
    if (!autoStart) return;
    window.history.replaceState({}, '');
  }, [autoStart]);
  useEffect(() => {
    if (!autoStart || autoStartedRef.current || !enabled || !sessionId) return;
    autoStartedRef.current = true;
    setSurfaceOpen(true);
    void start();
  }, [autoStart, enabled, sessionId, start]);

  const startCall = useCallback(() => {
    if (!enabled) return;
    if (!sessionId) {
      onEnsureSession?.();
      return;
    }
    setSurfaceOpen(true);
    void start();
  }, [enabled, sessionId, onEnsureSession, start]);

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
