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
import { useVoiceSession, type VoiceSessionController } from '../../lib/voice/useVoiceSession';

export interface VoiceCallUi {
  /** Gateway reports voice configured and a project is selected (or a call is
   *  already active, which always keeps the surface reachable). */
  enabled: boolean;
  /** Call is starting or active (as opposed to idle). */
  active: boolean;
  /** Call is still opening the microphone/socket. */
  starting: boolean;
  /** The inline voice composer should be shown in place of the chat input. */
  surfaceVisible: boolean;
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
  startCall: noop,
  showSurface: noop,
  backToChat: noop,
  hangUp: noop,
};

const VoiceCallUiContext = createContext<VoiceCallUi>(disabledUi);
const VoiceCallControllerContext = createContext<VoiceSessionController | null>(null);

interface VoiceStatusResponse {
  enabled?: boolean;
  capabilities?: {
    endpointSilenceMs?: number;
    minSpeechMs?: number;
    uplinkPrerollMs?: number;
    vadLocation?: 'server' | 'client';
  };
}

/** Per-project capability cache TTL; errors never enter the cache. */
const VOICE_STATUS_CACHE_TTL_MS = 60_000;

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
 * - `VoiceCallControllerContext` carries live call status, error and
 *   audio-interruption state and is consumed only by the small inline
 *   VoiceCallSurface, so voice-state updates do not re-render the composer.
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
  }>({});
  const [surfaceOpen, setSurfaceOpen] = useState(false);
  const statusCacheRef = useRef(
    new Map<string, { fetchedAt: number; response: VoiceStatusResponse }>(),
  );
  const voice = useVoiceSession({ projectId, sessionId, ...vad });

  useEffect(() => {
    const cacheKey = projectId ?? '';
    const apply = (data: VoiceStatusResponse | undefined) => {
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
      });
    };
    const cached = statusCacheRef.current.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < VOICE_STATUS_CACHE_TTL_MS) {
      apply(cached.response);
      return;
    }
    let cancelled = false;
    apiRequestShared<VoiceStatusResponse>('/api/voice/status')
      .then((data) => {
        if (cancelled) return;
        // Only successful responses are cached; a transient failure stays
        // non-sticky so the next project/session mount retries the fetch.
        statusCacheRef.current.set(cacheKey, {
          fetchedAt: Date.now(),
          response: data ?? {},
        });
        apply(data);
      })
      .catch(() => {
        // Keep the last known availability: a transient status fetch failure
        // must not hide the trigger or tear down an in-flight call surface.
        // The first failure still leaves `available` at its initial false.
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // The trigger is shown whenever voice is configured for the selected
  // project, including the pre-session welcome composer. Starting such a call
  // first creates a session (see `startCall`). An active call stays reachable
  // even if the capability fetch transiently fails.
  const active = voice.status !== 'idle';
  const enabled = Boolean(projectId) && (available || active);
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

  const clearRouterNavigationState = useCallback(() => {
    // React Router stores its location key/idx alongside the navigation state
    // in `history.state.usr`; replacing the whole object with `{}` broke
    // back/forward restoration, so clear only the user state.
    const current = window.history.state;
    window.history.replaceState(
      current && typeof current === 'object' ? { ...current, usr: null } : { usr: null },
      '',
    );
  }, []);

  // Keyed by session: the same ChatView/VoiceCallProvider can stay mounted
  // across the welcome composer -> new session navigation, so a plain boolean
  // guard would silently skip the second auto-start. `autoStart === false`
  // re-arms the guard as well (false -> true second flow).
  const autoStartedSessionRef = useRef<string | null>(null);
  // The navigation state that requested the call must not survive a reload.
  useEffect(() => {
    if (!autoStart) {
      autoStartedSessionRef.current = null;
      return;
    }
    clearRouterNavigationState();
  }, [autoStart, sessionId, clearRouterNavigationState]);
  useEffect(() => {
    if (!autoStart || !enabled || !sessionId) return;
    if (autoStartedSessionRef.current === sessionId) return;
    autoStartedSessionRef.current = sessionId;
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
      startCall,
      showSurface,
      backToChat,
      hangUp,
    }),
    [enabled, active, starting, surfaceVisible, startCall, showSurface, backToChat, hangUp],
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
